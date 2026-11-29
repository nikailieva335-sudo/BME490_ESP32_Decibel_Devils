#pragma once

#include "esp_err.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

/*
 * Touch Sensor Button Switch Module (TTP223-style) on GPIO17.
 *
 * The module drives its OUT pin HIGH while it is touched (default
 * "momentary" jumper setting). A background task polls the pin, debounces
 * it, and sends one task notification to `notify_task` per new touch, so the
 * receiving task can use ulTaskNotifyTake() to count presses.
 */
esp_err_t touch_button_init(TaskHandle_t notify_task);
