# dB Devils

## Project purpose

dB Devils is a speech-therapy practice prototype that helps people practice
voice loudness and pitch with immediate visual feedback. The iOS app includes
practice exercises for sustained voice, pitch glides, counting, and reading,
along with a clinician dashboard for assigning exercises. It can measure audio
from an iPhone or iPad microphone and is designed to work with the team's
ESP32-based `MicDB` microphone over Bluetooth Low Energy (BLE).

This repository also contains ESP32 microphone firmware, a browser-based
visualization app, and tools and data used during microphone testing.

## Authors

- Shriya Minocha
- Aaron Coley
- Saanvee Sunkura
- Nika Ilieva

## Repository contents

- `dBDevilsApp_11-23-2026.swift` — current SwiftUI iOS app source.
- `mic_sensor_esp32/` — ESP32 firmware project (ESP-IDF, built with PlatformIO).
- `web/` — browser-based dB Devils visualization app and its tests.
- `data_visual.py` — Python BLE microphone visualization tool.
- `Raw Data - Testing/` and `CADFiles/` — microphone test data and enclosure designs.
- `Archive/` — earlier app and firmware experiments.

## How to run

### Browser app

The browser app uses plain HTML, CSS, and JavaScript and has no package install
step. From the repository root, start a local static web server:

```sh
python -m http.server 8000
```

Open <http://localhost:8000/web/> in a browser. To run the browser app's tests
with Node.js:

```sh
node --test web/test/*.test.js
```

### iOS app

The repository currently contains the Swift source file but does not include an
Xcode project or workspace. To run it, use a Mac with Xcode:

1. Create a new iOS App project in Xcode using SwiftUI.
2. Add `dBDevilsApp_11-23-2026.swift` to the app target.
3. Add the Firebase iOS SDK packages/products used by the source
   (`FirebaseCore`, `FirebaseAuth`, and `FirebaseFirestore`) and the
   `GoogleSignIn-iOS` package/product (`GoogleSignIn`) through Xcode's Swift
   Package Manager.
4. Add a `GoogleService-Info.plist` for your Firebase project to the app target.
   Configure the app's URL Types with the `REVERSED_CLIENT_ID` from that file
   for Google Sign-In.
5. Add the microphone and Bluetooth usage descriptions to the app's Info.plist,
   select an iOS simulator or connected iPhone/iPad, and run the app from Xcode.

Firebase and Google Sign-In configuration must come from a project you are
authorized to use; these configuration files are not included in this repo.
The ESP32 microphone requires a Bluetooth-capable iPhone/iPad and a powered-on
`MicDB` board nearby. Other supported microphones can be used without the board.

### ESP32 firmware

Install PlatformIO Core (or the PlatformIO extension for VS Code) and the
Espressif32 platform. Connect the ESP32 DevKit board, then run these commands
from the repository root:

```sh
pio run -d mic_sensor_esp32
pio run -d mic_sensor_esp32 -t upload
pio device monitor -d mic_sensor_esp32 -b 115200
```

The firmware advertises over BLE as `MicDB`. Attach the microphone hardware
according to the wiring and pin definitions in the firmware before powering
the board.

### Python BLE visualization tool (optional)

Use Python 3, install the dependencies, and run the visualizer while the
`MicDB` board is powered on and in range:

```sh
python -m pip install -r requirements.txt
python data_visual.py
```

Bluetooth permissions may need to be granted to the terminal or Python
application, depending on the operating system.
