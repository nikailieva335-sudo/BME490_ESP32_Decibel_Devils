/*
 * Minimal NimBLE GATT server for the INMP441 audio stream.
 *
 * Service      : 6e400001-a1b2-4c3d-9e8f-0123456789ab
 *   Audio data : 6e400002-...  READ | NOTIFY  (chunked signed 16-bit I2S samples)
 *   Errors     : 6e400003-...  READ | NOTIFY  (uint32 bitmask)
 *
 * If your phone app expects the UUIDs from the nRF ble_lib, paste them in below.
 */

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_log.h"
#include "nvs_flash.h"
#include "nimble/nimble_port.h"
#include "nimble/nimble_port_freertos.h"
#include "host/ble_hs.h"
#include "host/ble_att.h"
#include "services/gap/ble_svc_gap.h"
#include "services/gatt/ble_svc_gatt.h"
#include "ble_lib.h"

static const char *TAG = "ble_lib";
#define DEVICE_NAME "MicDB"

/* UUIDs are written little-endian (byte order reversed from the string form) */
static const ble_uuid128_t svc_uuid =
	BLE_UUID128_INIT(0xab, 0x89, 0x67, 0x45, 0x23, 0x01, 0x8f, 0x9e,
			 0x3d, 0x4c, 0xb2, 0xa1, 0x01, 0x00, 0x40, 0x6e);
static const ble_uuid128_t level_uuid =
	BLE_UUID128_INIT(0xab, 0x89, 0x67, 0x45, 0x23, 0x01, 0x8f, 0x9e,
			 0x3d, 0x4c, 0xb2, 0xa1, 0x02, 0x00, 0x40, 0x6e);
static const ble_uuid128_t errors_uuid =
	BLE_UUID128_INIT(0xab, 0x89, 0x67, 0x45, 0x23, 0x01, 0x8f, 0x9e,
			 0x3d, 0x4c, 0xb2, 0xa1, 0x03, 0x00, 0x40, 0x6e);

static uint16_t level_handle;
static uint16_t errors_handle;

static volatile uint16_t conn_handle = BLE_HS_CONN_HANDLE_NONE;
static volatile bool level_notify_on;
static volatile bool errors_notify_on;
static volatile bool ble_enabled;        /* Toggled by the touch button */
static uint8_t own_addr_type;

static uint8_t audio_payload[253];
static uint16_t audio_payload_len;
static uint32_t error_flags;

static void start_advertising(void);

/* ---------------- GATT ---------------- */

static int chr_access(uint16_t conn, uint16_t attr_handle,
		      struct ble_gatt_access_ctxt *ctxt, void *arg)
{
	if (ctxt->op != BLE_GATT_ACCESS_OP_READ_CHR) {
		return BLE_ATT_ERR_UNLIKELY;
	}

	int rc;

	if (attr_handle == level_handle) {
		rc = os_mbuf_append(ctxt->om, audio_payload, audio_payload_len);
	} else {
		rc = os_mbuf_append(ctxt->om, &error_flags, sizeof(error_flags));
	}
	return rc == 0 ? 0 : BLE_ATT_ERR_INSUFFICIENT_RES;
}

static const struct ble_gatt_svc_def gatt_svcs[] = {
	{
		.type = BLE_GATT_SVC_TYPE_PRIMARY,
		.uuid = &svc_uuid.u,
		.characteristics = (struct ble_gatt_chr_def[]) {
			{
				.uuid       = &level_uuid.u,
				.access_cb  = chr_access,
				.flags      = BLE_GATT_CHR_F_READ | BLE_GATT_CHR_F_NOTIFY,
				.val_handle = &level_handle,
			},
			{
				.uuid       = &errors_uuid.u,
				.access_cb  = chr_access,
				.flags      = BLE_GATT_CHR_F_READ | BLE_GATT_CHR_F_NOTIFY,
				.val_handle = &errors_handle,
			},
			{ 0 },
		},
	},
	{ 0 },
};

/* ---------------- GAP ---------------- */

static int gap_event(struct ble_gap_event *event, void *arg)
{
	switch (event->type) {
	case BLE_GAP_EVENT_CONNECT:
		if (event->connect.status == 0) {
			conn_handle = event->connect.conn_handle;
			ESP_LOGI(TAG, "Connected");
		} else if (ble_enabled) {
			start_advertising();
		}
		break;

	case BLE_GAP_EVENT_DISCONNECT:
		ESP_LOGI(TAG, "Disconnected (reason %d)", event->disconnect.reason);
		conn_handle = BLE_HS_CONN_HANDLE_NONE;
		level_notify_on = false;
		errors_notify_on = false;
		if (ble_enabled) {
			start_advertising();
		}
		break;

	case BLE_GAP_EVENT_SUBSCRIBE:
		if (event->subscribe.attr_handle == level_handle) {
			level_notify_on = event->subscribe.cur_notify;
		} else if (event->subscribe.attr_handle == errors_handle) {
			errors_notify_on = event->subscribe.cur_notify;
		}
		break;

	case BLE_GAP_EVENT_ADV_COMPLETE:
		if (ble_enabled) {
			start_advertising();
		}
		break;

	default:
		break;
	}
	return 0;
}

static void start_advertising(void)
{
	struct ble_hs_adv_fields fields = { 0 };

	fields.flags = BLE_HS_ADV_F_DISC_GEN | BLE_HS_ADV_F_BREDR_UNSUP;
	fields.name = (uint8_t *)DEVICE_NAME;
	fields.name_len = strlen(DEVICE_NAME);
	fields.name_is_complete = 1;

	int rc = ble_gap_adv_set_fields(&fields);
	if (rc != 0) {
		ESP_LOGE(TAG, "adv_set_fields failed (%d)", rc);
		return;
	}

	struct ble_gap_adv_params params = {
		.conn_mode = BLE_GAP_CONN_MODE_UND,
		.disc_mode = BLE_GAP_DISC_MODE_GEN,
	};
	rc = ble_gap_adv_start(own_addr_type, NULL, BLE_HS_FOREVER, &params, gap_event, NULL);
	if (rc != 0 && rc != BLE_HS_EALREADY) {
		ESP_LOGE(TAG, "adv_start failed (%d)", rc);
	}
}

static void on_sync(void)
{
	ble_hs_id_infer_auto(0, &own_addr_type);
	if (ble_enabled) {
		start_advertising();
		ESP_LOGI(TAG, "Advertising as \"%s\"", DEVICE_NAME);
	} else {
		ESP_LOGI(TAG, "Bluetooth ready; waiting for the touch button");
	}
}

static void on_reset(int reason)
{
	ESP_LOGW(TAG, "NimBLE reset (%d)", reason);
}

static void host_task(void *param)
{
	nimble_port_run();              /* Returns only on nimble_port_stop() */
	nimble_port_freertos_deinit();
}

/* ---------------- Public API ---------------- */

int bluetooth_init(void *callbacks)
{
	(void)callbacks;

	esp_err_t err = nvs_flash_init();
	if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
		nvs_flash_erase();
		err = nvs_flash_init();
	}
	if (err != ESP_OK) {
		return err;
	}

	err = nimble_port_init();
	if (err != ESP_OK) {
		return err;
	}

	ble_hs_cfg.sync_cb = on_sync;
	ble_hs_cfg.reset_cb = on_reset;

	ble_svc_gap_init();
	ble_svc_gatt_init();

	int rc = ble_gatts_count_cfg(gatt_svcs);
	if (rc == 0) {
		rc = ble_gatts_add_svcs(gatt_svcs);
	}
	if (rc != 0) {
		return rc;
	}
	ble_svc_gap_device_name_set(DEVICE_NAME);

	nimble_port_freertos_init(host_task);
	return 0;
}

void bluetooth_set_enabled(bool enabled)
{
	ble_enabled = enabled;

	if (enabled) {
		/* If the host has not synced yet, on_sync() starts advertising. */
		if (ble_hs_synced()) {
			start_advertising();
			ESP_LOGI(TAG, "Bluetooth on: advertising as \"%s\"", DEVICE_NAME);
		}
		return;
	}

	int rc = ble_gap_adv_stop();
	if (rc != 0 && rc != BLE_HS_EALREADY) {
		ESP_LOGW(TAG, "adv_stop failed (%d)", rc);
	}

	uint16_t conn = conn_handle;
	if (conn != BLE_HS_CONN_HANDLE_NONE) {
		rc = ble_gap_terminate(conn, BLE_ERR_REM_USER_CONN_TERM);
		if (rc != 0 && rc != BLE_HS_ENOTCONN) {
			ESP_LOGW(TAG, "terminate failed (%d)", rc);
		}
	}
	ESP_LOGI(TAG, "Bluetooth off: not advertising, client disconnected");
}

void bluetooth_set_errors(uint32_t flags)
{
	error_flags |= flags;

	if (conn_handle != BLE_HS_CONN_HANDLE_NONE && errors_notify_on) {
		struct os_mbuf *om = ble_hs_mbuf_from_flat(&error_flags, sizeof(error_flags));

		if (om) {
			ble_gatts_notify_custom(conn_handle, errors_handle, om);
		}
	}
}

int bluetooth_send_audio_frame(uint16_t frame_id, uint16_t sample_rate_hz,
			       const int16_t *samples, uint16_t sample_count)
{
	if (conn_handle == BLE_HS_CONN_HANDLE_NONE || !level_notify_on) {
		return 0;
	}

	uint16_t mtu = ble_att_mtu(conn_handle);
	if (mtu <= 3 + 8) {
		return BLE_HS_EMSGSIZE;
	}

	size_t max_samples = (mtu - 3 - 8) / sizeof(int16_t);
	uint16_t offset = 0;

	while (offset < sample_count) {
		size_t count = sample_count - offset;
		if (count > max_samples) {
			count = max_samples;
		}

		audio_payload[0] = (uint8_t)(frame_id & 0xff);
		audio_payload[1] = (uint8_t)(frame_id >> 8);
		audio_payload[2] = (uint8_t)(offset & 0xff);
		audio_payload[3] = (uint8_t)(offset >> 8);
		audio_payload[4] = (uint8_t)(sample_count & 0xff);
		audio_payload[5] = (uint8_t)(sample_count >> 8);
		audio_payload[6] = (uint8_t)(sample_rate_hz & 0xff);
		audio_payload[7] = (uint8_t)(sample_rate_hz >> 8);

		for (size_t i = 0; i < count; i++) {
			uint16_t sample = (uint16_t)samples[offset + i];
			audio_payload[8 + 2 * i] = (uint8_t)(sample & 0xff);
			audio_payload[9 + 2 * i] = (uint8_t)(sample >> 8);
		}

		audio_payload_len = 8 + 2 * count;
		struct os_mbuf *om =
			ble_hs_mbuf_from_flat(audio_payload, audio_payload_len);
		if (!om) {
			return BLE_HS_ENOMEM;
		}

		int rc = ble_gatts_notify_custom(conn_handle, level_handle, om);
		if (rc != 0) {
			return rc;
		}

		offset += count;
		if (offset < sample_count) {
			vTaskDelay(pdMS_TO_TICKS(1));
		}
	}

	return 0;
}