import Foundation
import SwiftUI
import CoreBluetooth

private let micDBName = "MicDB"
private let serviceUUID = CBUUID(string: "6e400001-a1b2-4c3d-9e8f-0123456789ab")
private let audioUUID = CBUUID(string: "6e400002-a1b2-4c3d-9e8f-0123456789ab")
private let errorsUUID = CBUUID(string: "6e400003-a1b2-4c3d-9e8f-0123456789ab")

private struct FrameAssembly {
    let sampleCount: Int
    let sampleRate: Int
    var samples: [Int16]
    var received: [Bool]

    var isComplete: Bool {
        received.allSatisfy { $0 }
    }
}

final class ESP32BLEManager: NSObject, ObservableObject {
    @Published private(set) var status = "Starting Bluetooth..."
    @Published private(set) var isConnected = false
    @Published private(set) var packetsReceived = 0
    @Published private(set) var completeFrames = 0
    @Published private(set) var latestFrameID: UInt16?
    @Published private(set) var latestSampleRate: UInt16?
    @Published private(set) var latestSampleCount: UInt16?
    @Published private(set) var latestPacketBytes = 0
    @Published private(set) var latestDB: Double?
    @Published private(set) var latestDBFS: Double?
    @Published private(set) var latestPeak = 0.0
    @Published private(set) var latestPitchHz: Double?
    @Published private(set) var lastError = ""

    private var central: CBCentralManager!
    private var peripheral: CBPeripheral?
    private var audioCharacteristic: CBCharacteristic?
    private var frames: [UInt16: FrameAssembly] = [:]
    private var pitchHistory: [Double] = []
    private var invalidPitchFrames = 0

    private let sampleRate = 8_000.0
    private let splCalibrationOffsetDB = 107.0
    private let frequencyAverageWindow = 7
    private let minVoiceFrequency = 60.0
    private let maxVoiceFrequency = 1_200.0
    private let yinThreshold = 0.30

    override init() {
        super.init()
        central = CBCentralManager(delegate: self, queue: .main)
    }

    func connect() {
        guard central.state == .poweredOn else {
            status = "Bluetooth is not ready"
            return
        }

        lastError = ""
        status = "Scanning for \(micDBName)..."
        central.scanForPeripherals(withServices: nil, options: [
            CBCentralManagerScanOptionAllowDuplicatesKey: false
        ])
    }

    func disconnect() {
        central.stopScan()
        if let peripheral {
            central.cancelPeripheralConnection(peripheral)
        }
    }

    private func handleAudioPacket(_ data: Data) {
        guard data.count >= 8 else {
            lastError = "Received a packet shorter than the 8-byte header"
            return
        }

        let frameID = data.readUInt16LE(at: 0)
        let offset = Int(data.readUInt16LE(at: 2))
        let sampleCount = Int(data.readUInt16LE(at: 4))
        let sampleRate = data.readUInt16LE(at: 6)
        let sampleBytes = data.count - 8

        guard sampleCount > 0, sampleBytes.isMultiple(of: 2) else {
            lastError = "Received an invalid audio packet"
            return
        }

        let packetSampleCount = sampleBytes / 2
        guard offset >= 0, offset + packetSampleCount <= sampleCount else {
            lastError = "Received an audio packet with an invalid offset"
            return
        }

        packetsReceived += 1
        latestFrameID = frameID
        latestSampleRate = sampleRate
        latestSampleCount = UInt16(sampleCount)
        latestPacketBytes = data.count

        if frames[frameID] == nil {
            frames[frameID] = FrameAssembly(
                sampleCount: sampleCount,
                sampleRate: Int(sampleRate),
                samples: Array(repeating: 0, count: sampleCount),
                received: Array(repeating: false, count: sampleCount)
            )
        }

        guard var frame = frames[frameID],
              frame.sampleCount == sampleCount,
              frame.sampleRate == Int(sampleRate) else {
            lastError = "Received inconsistent packets for frame \(frameID)"
            return
        }

        for sampleIndex in 0..<packetSampleCount {
            let byteIndex = 8 + sampleIndex * 2
            frame.samples[offset + sampleIndex] = Int16(
                bitPattern: data.readUInt16LE(at: byteIndex)
            )
            frame.received[offset + sampleIndex] = true
        }

        if frame.isComplete {
            completeFrames += 1
            latestDB = measureAWeightedDB(samples: frame.samples)
            latestDBFS = latestDB.map { $0 - splCalibrationOffsetDB }
            latestPeak = frame.samples.reduce(0.0) {
                max($0, abs(Double($1)) / 32_768.0)
            }
            let pitch = estimatePitch(samples: frame.samples)
            if pitch > 0.0 {
                pitchHistory.append(pitch)
                if pitchHistory.count > frequencyAverageWindow {
                    pitchHistory.removeFirst()
                }
                invalidPitchFrames = 0
            } else {
                invalidPitchFrames += 1
                if invalidPitchFrames >= 3 {
                    pitchHistory.removeAll()
                }
            }
            latestPitchHz = pitchHistory.isEmpty
                ? 0.0
                : pitchHistory.reduce(0.0, +) / Double(pitchHistory.count)
            frames.removeValue(forKey: frameID)
        } else {
            frames[frameID] = frame
        }

        while frames.count > 8 {
            frames.removeValue(forKey: frames.keys.sorted().first!)
        }
    }

    private func measureAWeightedDB(samples: [Int16]) -> Double {
        let count = samples.count
        guard count > 0 else {
            return 0.0
        }

        let centered = samples.map { Double($0) }
        let mean = centered.reduce(0.0, +) / Double(count)
        let windowed = centered.enumerated().map { index, value in
            (value - mean) * (0.5 - 0.5 * cos(2.0 * Double.pi * Double(index) / Double(count - 1)))
        }

        var weightedPower = 0.0
        for bin in 0...(count / 2) {
            var real = 0.0
            var imaginary = 0.0
            let frequency = Double(bin) * sampleRate / Double(count)

            for index in 0..<count {
                let angle = 2.0 * Double.pi * Double(bin * index) / Double(count)
                real += windowed[index] * cos(angle)
                imaginary -= windowed[index] * sin(angle)
            }

            let frequencySquared = max(frequency, 1.0e-12) * max(frequency, 1.0e-12)
            let numerator = pow(12_194.0, 2.0) * pow(frequencySquared, 2.0)
            let denominator =
                (frequencySquared + pow(20.6, 2.0))
                * sqrt(
                    (frequencySquared + pow(107.7, 2.0))
                    * (frequencySquared + pow(737.9, 2.0))
                )
                * (frequencySquared + pow(12_194.0, 2.0))
            let ra = denominator > 0.0 ? numerator / denominator : 0.0
            let weighting = ra > 0.0
                ? pow(10.0, (20.0 * log10(ra) + 2.0) / 20.0)
                : 0.0
            let multiplier = (bin > 0 && bin < count / 2) ? 2.0 : 1.0
            weightedPower += (real * real + imaginary * imaginary)
                * weighting * weighting * multiplier
        }

        let windowPower = windowed.reduce(0.0) { $0 + $1 * $1 }
        let meanSquare = weightedPower / (Double(count) * windowPower)
        let rms = sqrt(max(meanSquare, 0.0))
        let fullScaleSineRMS = 32_768.0 / sqrt(2.0)
        let dbfs = 20.0 * log10(max(rms, 1.0) / fullScaleSineRMS)
        return dbfs + splCalibrationOffsetDB
    }

    private func estimatePitch(samples: [Int16]) -> Double {
        let count = samples.count
        guard count > 0 else {
            return 0.0
        }

        let mean = samples.reduce(0.0) { $0 + Double($1) } / Double(count)
        let meanRemoved = samples.map { Double($0) - mean }
        let highpassCutoff = 80.0
        let w0 = 2.0 * Double.pi * highpassCutoff / sampleRate
        let alpha = sin(w0) / (2.0 * 0.7071)
        let cosw = cos(w0)
        let a0 = 1.0 + alpha
        let b0 = (1.0 + cosw) / 2.0 / a0
        let b1 = -(1.0 + cosw) / a0
        let b2 = b0
        let a1 = -2.0 * cosw / a0
        let a2 = (1.0 - alpha) / a0

        var filtered = Array(repeating: 0.0, count: count)
        var x1 = 0.0
        var x2 = 0.0
        var y1 = 0.0
        var y2 = 0.0

        for index in 0..<count {
            let x0 = meanRemoved[index]
            let y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
            filtered[index] = y0
            x2 = x1
            x1 = x0
            y2 = y1
            y1 = y0
        }

        let minLag = max(1, Int(sampleRate / maxVoiceFrequency))
        let maxLag = min(count - 1, Int(sampleRate / minVoiceFrequency))
        guard minLag <= maxLag else {
            return 0.0
        }

        var cmnd = Array(repeating: 1.0, count: maxLag + 1)
        var runningSum = 0.0

        for lag in 1...maxLag {
            var difference = 0.0
            for index in 0..<(count - lag) {
                let delta = filtered[index] - filtered[index + lag]
                difference += delta * delta
            }

            runningSum += difference
            if runningSum > 1.0e-12 {
                cmnd[lag] = difference * Double(lag) / runningSum
            }
        }

        var selectedLag: Int?
        var lag = minLag
        while lag <= maxLag {
            if cmnd[lag] < yinThreshold {
                while lag < maxLag && cmnd[lag + 1] < cmnd[lag] {
                    lag += 1
                }
                selectedLag = lag
                break
            }
            lag += 1
        }

        guard let selectedLag else {
            return 0.0
        }

        var refinedLag = Double(selectedLag)
        if selectedLag > 1 && selectedLag < maxLag {
            let left = cmnd[selectedLag - 1]
            let center = cmnd[selectedLag]
            let right = cmnd[selectedLag + 1]
            let denominator = left - 2.0 * center + right
            if abs(denominator) > 1.0e-12 {
                let correction = 0.5 * (left - right) / denominator
                refinedLag += max(-1.0, min(1.0, correction))
            }
        }

        guard refinedLag > 0.0 else {
            return 0.0
        }

        let frequency = sampleRate / refinedLag
        return frequency >= minVoiceFrequency && frequency <= maxVoiceFrequency
            ? frequency
            : 0.0
    }
}

extension ESP32BLEManager: CBCentralManagerDelegate {
    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        switch central.state {
        case .poweredOn:
            status = "Bluetooth ready"
        case .poweredOff:
            status = "Bluetooth is turned off"
        case .unauthorized:
            status = "Bluetooth permission was denied"
        case .unsupported:
            status = "Bluetooth Low Energy is unsupported"
        case .resetting:
            status = "Bluetooth is resetting..."
        case .unknown:
            status = "Bluetooth state is unknown"
        @unknown default:
            status = "Unknown Bluetooth state"
        }
    }

    func centralManager(
        _ central: CBCentralManager,
        didDiscover peripheral: CBPeripheral,
        advertisementData: [String: Any],
        rssi RSSI: NSNumber
    ) {
        guard peripheral.name == micDBName else {
            return
        }

        central.stopScan()
        self.peripheral = peripheral
        peripheral.delegate = self
        status = "Found \(micDBName); connecting..."
        central.connect(peripheral)
    }

    func centralManager(
        _ central: CBCentralManager,
        didConnect peripheral: CBPeripheral
    ) {
        isConnected = true
        status = "Connected; discovering services..."
        peripheral.discoverServices([serviceUUID])
    }

    func centralManager(
        _ central: CBCentralManager,
        didFailToConnect peripheral: CBPeripheral,
        error: Error?
    ) {
        isConnected = false
        status = "Connection failed"
        lastError = error?.localizedDescription ?? "Unknown connection error"
    }

    func centralManager(
        _ central: CBCentralManager,
        didDisconnectPeripheral peripheral: CBPeripheral,
        error: Error?
    ) {
        isConnected = false
        audioCharacteristic = nil
        status = "Disconnected"
        if let error {
            lastError = error.localizedDescription
        }
    }
}

extension ESP32BLEManager: CBPeripheralDelegate {
    func peripheral(
        _ peripheral: CBPeripheral,
        didDiscoverServices error: Error?
    ) {
        if let error {
            status = "Service discovery failed"
            lastError = error.localizedDescription
            return
        }

        guard let service = peripheral.services?.first(where: {
            $0.uuid == serviceUUID
        }) else {
            status = "ESP32 service was not found"
            return
        }

        status = "Service found; discovering characteristics..."
        peripheral.discoverCharacteristics([audioUUID, errorsUUID], for: service)
    }

    func peripheral(
        _ peripheral: CBPeripheral,
        didDiscoverCharacteristicsFor service: CBService,
        error: Error?
    ) {
        if let error {
            status = "Characteristic discovery failed"
            lastError = error.localizedDescription
            return
        }

        guard let characteristics = service.characteristics else {
            status = "No characteristics were found"
            return
        }

        for characteristic in characteristics {
            if characteristic.uuid == audioUUID {
                audioCharacteristic = characteristic
                peripheral.setNotifyValue(true, for: characteristic)
            } else if characteristic.uuid == errorsUUID {
                peripheral.setNotifyValue(true, for: characteristic)
            }
        }

        status = "Connected; waiting for audio packets..."
    }

    func peripheral(
        _ peripheral: CBPeripheral,
        didUpdateValueFor characteristic: CBCharacteristic,
        error: Error?
    ) {
        if let error {
            lastError = error.localizedDescription
            return
        }

        guard characteristic.uuid == audioUUID,
              let data = characteristic.value else {
            return
        }

        handleAudioPacket(data)
    }

    func peripheral(
        _ peripheral: CBPeripheral,
        didUpdateNotificationStateFor characteristic: CBCharacteristic,
        error: Error?
    ) {
        if let error {
            status = "Notification setup failed"
            lastError = error.localizedDescription
            return
        }

        guard characteristic.uuid == audioUUID else {
            return
        }

        if characteristic.isNotifying {
            status = "Connected; audio notifications enabled"
        } else {
            status = "Connected; audio notifications are disabled"
            lastError = "The iPad did not subscribe to the audio characteristic"
        }
    }
}

private extension Data {
    func readUInt16LE(at offset: Int) -> UInt16 {
        UInt16(self[offset]) | (UInt16(self[offset + 1]) << 8)
    }
}

struct ContentView: View {
    @StateObject private var bluetooth = ESP32BLEManager()

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("ESP32 BLE Test")
                .font(.largeTitle.bold())

            Text(bluetooth.status)
                .foregroundStyle(bluetooth.isConnected ? .green : .primary)

            Divider()

            Text("Packets received: \(bluetooth.packetsReceived)")
            Text("Complete frames: \(bluetooth.completeFrames)")
            Text("Latest frame: \(bluetooth.latestFrameID.map(String.init) ?? "-")")
            Text("Sample rate: \(bluetooth.latestSampleRate.map { "\($0) Hz" } ?? "-")")
            Text("Samples per frame: \(bluetooth.latestSampleCount.map(String.init) ?? "-")")
            Text("Latest packet: \(bluetooth.latestPacketBytes) bytes")
            Text("Sound level: \(bluetooth.latestDB.map { String(format: "%.1f dBA", $0) } ?? "-")")
            Text("Raw level: \(bluetooth.latestDBFS.map { String(format: "%.1f dBFS", $0) } ?? "-")")
            Text("Peak amplitude: \(String(format: "%.4f", bluetooth.latestPeak))")
            Text("Pitch: \(bluetooth.latestPitchHz.map { $0 > 0.0 ? String(format: "%.0f Hz", $0) : "Unvoiced" } ?? "-")")

            if !bluetooth.lastError.isEmpty {
                Text("Error: \(bluetooth.lastError)")
                    .foregroundStyle(.red)
                    .font(.footnote)
            }

            Spacer()

            Button(bluetooth.isConnected ? "Disconnect" : "Scan for MicDB") {
                if bluetooth.isConnected {
                    bluetooth.disconnect()
                } else {
                    bluetooth.connect()
                }
            }
            .buttonStyle(.borderedProminent)
        }
        .padding()
    }
}

@main
struct ESP32BLETestApp: App {
    var body: some Scene {
        WindowGroup {
            ContentView()
        }
    }
}
