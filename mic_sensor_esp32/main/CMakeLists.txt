idf_component_register(
	SRCS "main.c" "ble_lib.c" "touch_button.c"
	INCLUDE_DIRS "."
	PRIV_REQUIRES driver esp_driver_gpio bt nvs_flash
)