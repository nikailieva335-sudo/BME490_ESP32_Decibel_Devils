#include "touch_button.h"

#include "driver/gpio.h"
#include "esp_log.h"

static const char *TAG = "touch_btn";

#define TOUCH_GPIO           GPIO_NUM_17
#define TOUCH_ACTIVE_LEVEL   1      /* Module output is HIGH while touched */
#define TOUCH_POLL_MS        10
#define TOUCH_DEBOUNCE_POLLS 3      /* Level must hold for 30 ms to count */

static TaskHandle_t target_task;

static void touch_task(void *arg)
{
	(void)arg;

	int stable = gpio_get_level(TOUCH_GPIO);
	int changed_polls = 0;

	while (1) {
		vTaskDelay(pdMS_TO_TICKS(TOUCH_POLL_MS));

		int level = gpio_get_level(TOUCH_GPIO);
		if (level == stable) {
			changed_polls = 0;
			continue;
		}

		if (++changed_polls < TOUCH_DEBOUNCE_POLLS) {
			continue;
		}

		stable = level;
		changed_polls = 0;

		/* Only the start of a touch counts as a press; letting go does nothing. */
		if (stable == TOUCH_ACTIVE_LEVEL) {
			ESP_LOGI(TAG, "Touch detected");
			xTaskNotifyGive(target_task);
		}
	}
}

esp_err_t touch_button_init(TaskHandle_t notify_task)
{
	target_task = notify_task;

	const gpio_config_t cfg = {
		.pin_bit_mask = 1ULL << TOUCH_GPIO,
		.mode = GPIO_MODE_INPUT,
		/* Holds the pin LOW (not touched) if the module is unplugged. */
		.pull_up_en = GPIO_PULLUP_DISABLE,
		.pull_down_en = GPIO_PULLDOWN_ENABLE,
		.intr_type = GPIO_INTR_DISABLE,
	};

	esp_err_t err = gpio_config(&cfg);
	if (err != ESP_OK) {
		return err;
	}

	BaseType_t ok = xTaskCreate(touch_task, "touch_btn", 2048, NULL, 5, NULL);
	return ok == pdPASS ? ESP_OK : ESP_ERR_NO_MEM;
}
