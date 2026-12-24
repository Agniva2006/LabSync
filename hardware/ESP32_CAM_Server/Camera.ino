/*
  ============================================================
  LabSync ESP32-CAM Low-Power Server + UDP Discovery

  Board:
    AI Thinker ESP32-CAM

  Camera:
    OV2640
    Resolution: QVGA 320 x 240

  Network:
    Dynamic DHCP
    Original UDP discovery retained
    mDNS: esp32cam.local
    Optional backend IP registration

  Original UDP discovery retained:
    Sends: espcam_ip=192.168.x.x
    Destination port: 4210
    Local UDP port: 4211
    Interval: 1 second

  HTTP endpoints:

    GET /start
        Wake OV2640
        Initialize camera
        Enable captures

    GET /capture
        Return one JPEG

    GET :81/stream
        MJPEG preview; control requests remain available on port 80
        If camera is asleep, automatically wake it first

    GET /stop
        Deinitialize camera
        PWDN HIGH
        Apply configured idle WiFi mode

    GET /status
        ACTIVE or SLEEP

  IDLE:
    WiFi        = connected; idle modem sleep configurable (default off)
    UDP         = active
    mDNS        = active
    HTTP        = active
    OV2640      = powered down
    Camera XCLK = stopped
    Framebuffer = released
  ============================================================
  here we are using esp cam version "ESP32-CAM	2.0.17" because we where getting error {Compilation error: #error "LabSync face detection requires ESP32-CAM Arduino-ESP32 2.0.17 (legacy ESP-DL HumanFaceDetectMSR01). Select AI Thinker ESP32-CAM, enable PSRAM and Huge APP."}
*/

#include <Arduino.h>
#include <WiFi.h>
#include <WiFiUdp.h>
#include <ESPmDNS.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>

#include "esp_camera.h"
#include "img_converters.h"
#include <new>
#if !__has_include("human_face_detect_msr01.hpp")
#error "LabSync face detection requires ESP32-CAM Arduino-ESP32 2.0.17 (legacy ESP-DL HumanFaceDetectMSR01). Select AI Thinker ESP32-CAM, enable PSRAM and Huge APP."
#endif
#include "human_face_detect_msr01.hpp"
#include "esp_err.h"
#include "esp_http_server.h"
#include <atomic>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>
#include <freertos/task.h>
#include "esp_heap_caps.h"
#include "esp_system.h"

// ============================================================
// WIFI SETTINGS
// ============================================================

#include "labsync_secrets.h"


// ============================================================
// OPTIONAL BACKEND REGISTRATION
// ============================================================
// Production Google Cloud Run Backend in Mumbai (asia-south1)
// The camera will POST its current DHCP IP to the backend.
// ============================================================

const char *SERVER_URL = "https://labsync-460952407297.asia-south1.run.app";
const char *ROOM_ID = "ROOM-001";

// Optional. Invalid SERVER_URL values are skipped.
// UDP + mDNS continue to work with this disabled.
constexpr bool ENABLE_BACKEND_REGISTRATION = true;

// Keep the HTTP wake channel responsive. Only OV2640 powers down at idle.
// Set true only after repeated wake tests on your access point.
constexpr bool ENABLE_IDLE_WIFI_MODEM_SLEEP = false;

unsigned long lastDynamicIpRegister = 0;
constexpr unsigned long DYNAMIC_IP_REFRESH_INTERVAL_MS = 60000;

// ============================================================
// ORIGINAL UDP DISCOVERY - RETAINED
// ============================================================

#define DISCOVERY_PORT 4210
#define CAMERA_UDP_LOCAL_PORT 4211

WiFiUDP udp;
bool udpStarted = false;

String espcam_ip = "";

unsigned long lastBroadcast = 0;
constexpr unsigned long BROADCAST_INTERVAL = 1000;

// ============================================================
// MDNS
// ============================================================

const char *MDNS_HOSTNAME = "esp32cam";
bool mdnsRunning = false;

// ============================================================
// CAMERA SETTINGS
// ============================================================

#define CAMERA_RESOLUTION FRAMESIZE_QVGA
#define CAMERA_JPEG_QUALITY 16 // Bounded stream frames; larger value means stronger JPEG compression.

// ============================================================
// AI THINKER ESP32-CAM PIN DEFINITIONS
// ============================================================

#define PWDN_GPIO_NUM 32
#define RESET_GPIO_NUM -1

#define FLASH_LED_PIN 4

#define XCLK_GPIO_NUM 0

#define SIOD_GPIO_NUM 26
#define SIOC_GPIO_NUM 27

#define Y9_GPIO_NUM 35
#define Y8_GPIO_NUM 34
#define Y7_GPIO_NUM 39
#define Y6_GPIO_NUM 36
#define Y5_GPIO_NUM 21
#define Y4_GPIO_NUM 19
#define Y3_GPIO_NUM 18
#define Y2_GPIO_NUM 5

#define VSYNC_GPIO_NUM 25
#define HREF_GPIO_NUM 23
#define PCLK_GPIO_NUM 22

// ============================================================
// CAMERA / HTTP STATE
// ============================================================

std::atomic<bool> cameraEnabled{false};
std::atomic<bool> cameraInitialized{false};

httpd_handle_t cameraServer = nullptr;

httpd_uri_t rootUri = {};
httpd_uri_t startUri = {};
httpd_uri_t stopUri = {};
httpd_uri_t statusUri = {};
httpd_uri_t captureUri = {};
httpd_uri_t flashUri = {};

// ============================================================
// FUNCTION PROTOTYPES
// ============================================================

esp_err_t sendText(httpd_req_t *req, const char *text);

bool initializeCamera();
void sleepCamera();

esp_err_t rootHandler(httpd_req_t *req);
esp_err_t startHandler(httpd_req_t *req);
esp_err_t stopHandler(httpd_req_t *req);
esp_err_t statusHandler(httpd_req_t *req);
esp_err_t captureHandler(httpd_req_t *req);
esp_err_t flashHandler(httpd_req_t *req);

bool startHttpServer();

IPAddress getBroadcastIP();
void startUDP();
void broadcastCameraIP();

void connectWiFi();
void registerCameraWithBackend();

bool startMDNS();

// Port 80 remains available for /start, /status, /capture and /stop while
// port 81 serves the long-running MJPEG request. Camera frames are serialized.
SemaphoreHandle_t cameraMutex = nullptr;
httpd_handle_t streamServer = nullptr;
httpd_uri_t streamUri = {};
std::atomic<bool> streamStopRequested{true};
std::atomic<bool> streamClientActive{false};
std::atomic<uint32_t> cameraStreamGeneration{0};
constexpr uint32_t MJPEG_FRAME_INTERVAL_MS = 90; // Match reference pacing; not a guaranteed FPS.

// Main ESP32 sends a UDP lease while its preview session is open.
std::atomic<uint32_t> cameraLastLease{0};
std::atomic<uint32_t> cameraLastFrame{0};
std::atomic<bool> cameraSleepPending{false};
constexpr uint32_t CAMERA_IDLE_TIMEOUT_MS = 25000;
constexpr size_t MAX_STREAM_JPEG_BYTES = 16000;
// Use the working reference's QVGA RGB888 input and MSR01 parameters.
// Decode only sampled frames on the dedicated detector task. JPEG stays
// unchanged for TFT preview and server recognition.
constexpr uint32_t FACE_REST_MS = 850; // rest AFTER each inference; never run every preview frame
constexpr uint32_t FACE_RESULT_MAX_AGE_MS = 3000;
constexpr int DETECT_W = 320, DETECT_H = 240;
constexpr size_t DETECT_RGB_BYTES = DETECT_W * DETECT_H * 3;
constexpr float FACE_SCORE = 0.20F;
constexpr float FACE_RESIZE_SCALE = 0.30F;
enum DetectionState { DET_EMPTY, DET_WRITING, DET_WORKING, DET_READY };
struct LocalDetection {
  int count = -1, x = 0, y = 0, w = 0, h = 0;
  unsigned score = 0;
};
static std::atomic<int> detectState{DET_EMPTY};
static std::atomic<bool> detectAvailable{false};
static TaskHandle_t detectTask = nullptr;
static uint8_t *detectJpeg = nullptr;
static uint8_t *detectRgb = nullptr;
static size_t detectLength = 0;
static uint32_t detectGeneration = 0, detectCapturedAt = 0;
static std::atomic<uint32_t> detectLastDone{0}, detectRestFor{FACE_REST_MS};
static LocalDetection detectResult;
static bool takeDetection(uint8_t *jpeg, size_t &length, LocalDetection &r, uint32_t generation, uint32_t &age);
static void faceDetectorWorker(void *parameter) {
  (void)parameter;
  // MSR01 only, initialized once. No second stage or local recognition.
  HumanFaceDetectMSR01 detector(FACE_SCORE, 0.5F, 10, FACE_RESIZE_SCALE);
  detectAvailable.store(true);
  Serial.printf("[LOCAL-FACE] MSR01 ready: QVGA RGB888, score=%.2f scale=%.2f\n",
                FACE_SCORE, FACE_RESIZE_SCALE);
  for (;;) {
    ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
    if (detectState.load() != DET_WORKING) continue;
    LocalDetection r;
    const uint32_t start = millis();
    if (cameraEnabled.load() && !streamStopRequested.load() && detectGeneration == cameraStreamGeneration.load() &&
        fmt2rgb888(detectJpeg, detectLength, PIXFORMAT_JPEG, detectRgb)) {
      auto &faces = detector.infer(detectRgb, {DETECT_H, DETECT_W, 3});
      // Keep the actual candidate count for the existing single-face safety
      // rule. Box coordinates are already on the original QVGA JPEG.
      r.count = min(static_cast<int>(faces.size()), 10);
      if (r.count == 1) {
        const auto &f = faces.front();
        if (f.box.size() >= 4) {
          const int x1 = constrain(f.box[0], 0, DETECT_W - 1);
          const int y1 = constrain(f.box[1], 0, DETECT_H - 1);
          const int x2 = constrain(f.box[2], 0, DETECT_W - 1);
          const int y2 = constrain(f.box[3], 0, DETECT_H - 1);
          if (x2 > x1 && y2 > y1) {
            r.x = x1; r.y = y1; r.w = x2 - x1 + 1; r.h = y2 - y1 + 1;
            r.score = f.score >= 0.0f && f.score <= 1.0f ?
                static_cast<unsigned>(f.score * 100.0f + 0.5f) : 0;
          } else r.count = -1;
        } else r.count = -1;
      }
    } else if (cameraEnabled.load() && !streamStopRequested.load() &&
               detectGeneration == cameraStreamGeneration.load()) {
      Serial.println("[LOCAL-FACE] JPEG-to-RGB888 conversion failed");
    }
    detectResult = r;
    const uint32_t inferenceMs = millis() - start;
    detectRestFor.store(max(FACE_REST_MS, min(static_cast<uint32_t>(2500), inferenceMs * 2U)));
    detectLastDone.store(millis());
    // Generation guards against a late result from an earlier camera session.
    detectState.store(DET_READY);
    Serial.printf("[LOCAL-FACE] faces=%d score=%u box=%d,%d,%d,%d detect=%lu ms rest=%lu ms\n",
                  r.count, r.score, r.x, r.y, r.w, r.h,
                  (unsigned long)inferenceMs, (unsigned long)detectRestFor.load());
  }
}
static bool initFaceDetector() {
  if (detectTask) return true;
  if (!psramFound()) { Serial.println("[LOCAL-FACE] PSRAM is required"); return false; }
  detectJpeg = static_cast<uint8_t *>(heap_caps_malloc(MAX_STREAM_JPEG_BYTES,
                                                      MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  detectRgb = static_cast<uint8_t *>(heap_caps_malloc(DETECT_RGB_BYTES,
                                                     MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  if (!detectJpeg || !detectRgb) {
    free(detectJpeg); free(detectRgb);
    detectJpeg = nullptr; detectRgb = nullptr;
    Serial.println("[LOCAL-FACE] PSRAM allocation failed");
    return false;
  }
  // Keep inference on the application core, separate from the stream server.
  if (xTaskCreatePinnedToCore(faceDetectorWorker, "localFace", 12288, nullptr, 1,
                             &detectTask, 1) != pdPASS) {
    free(detectJpeg); free(detectRgb);
    detectJpeg = nullptr; detectRgb = nullptr; detectTask = nullptr;
    Serial.println("[LOCAL-FACE] Could not create detector task");
    return false;
  }
  return true;
}
static void queueDetection(const uint8_t *jpeg, size_t len, uint32_t generation, uint32_t capturedAt) {
  if (!detectAvailable.load() || !detectTask || !len || len > MAX_STREAM_JPEG_BYTES) return;
  if (detectLastDone.load() && millis() - detectLastDone.load() < detectRestFor.load()) return;
  int expected = DET_EMPTY;
  if (!detectState.compare_exchange_strong(expected, DET_WRITING)) return;
  memcpy(detectJpeg, jpeg, len);
  detectLength = len; detectGeneration = generation; detectCapturedAt = capturedAt;
  detectState.store(DET_WORKING);
  xTaskNotifyGive(detectTask);
}
static bool takeDetection(uint8_t *jpeg, size_t &length, LocalDetection &r,
                          uint32_t generation, uint32_t &age) {
  if (detectState.load() != DET_READY) return false;
  age = millis() - detectCapturedAt;
  const bool sameSession = detectGeneration == generation;
  const bool current = sameSession && age <= FACE_RESULT_MAX_AGE_MS;
  if (current) { length = detectLength; memcpy(jpeg, detectJpeg, length); r = detectResult; }
  else if (sameSession) Serial.printf("[LOCAL-FACE] Stale result discarded: age=%lu ms\n",
                                     (unsigned long)age);
  detectState.store(DET_EMPTY);
  return current;
}
TaskHandle_t cameraRegistrationTask = nullptr;
std::atomic<bool> cameraRegistrationRequested{false};
uint32_t lastCameraReconnect = 0;
void processCameraLease();
void maintainCameraStandby();
void cameraRegistrationWorker(void *parameter);

class CameraGuard {
public:
  explicit CameraGuard(uint32_t timeoutMs = 7000)
      : locked_(cameraMutex && xSemaphoreTake(cameraMutex, pdMS_TO_TICKS(timeoutMs)) == pdTRUE) {}
  ~CameraGuard() { if (locked_) xSemaphoreGive(cameraMutex); }
  bool locked() const { return locked_; }
private:
  bool locked_;
};

esp_err_t streamHandler(httpd_req_t *req);
bool startStreamServer();

esp_err_t streamHandler(httpd_req_t *req) {
  if (!cameraEnabled.load() || streamStopRequested.load()) {
    CameraGuard guard(1200);
    if (!guard.locked()) { httpd_resp_set_status(req, "503 Service Unavailable"); return sendText(req, "CAMERA_BUSY"); }
    if (!initializeCamera()) { httpd_resp_set_status(req, "500 Internal Server Error"); return sendText(req, "CAMERA_INIT_FAILED"); }
    camera_fb_t *first = esp_camera_fb_get();
    if (!first) { sleepCamera(); httpd_resp_set_status(req, "500 Internal Server Error"); return sendText(req, "CAMERA_FRAME_FAILED"); }
    esp_camera_fb_return(first);
    cameraEnabled.store(true); streamStopRequested.store(false); cameraSleepPending.store(false);
    cameraLastLease.store(millis()); cameraLastFrame.store(millis());
  }
  uint8_t *copy = static_cast<uint8_t *>(heap_caps_malloc(MAX_STREAM_JPEG_BYTES,
      psramFound() ? MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT : MALLOC_CAP_8BIT));
  if (!copy) { httpd_resp_set_status(req, "503 Service Unavailable"); return sendText(req, "STREAM_MEMORY_LOW"); }
  streamClientActive.store(true);
  const uint32_t generation = cameraStreamGeneration.load();
  httpd_resp_set_type(req, "multipart/x-mixed-replace;boundary=LabSyncFrameBoundary");
  httpd_resp_set_hdr(req, "Cache-Control", "no-store");
  httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
  esp_err_t result = ESP_OK;
  const uint32_t streamStartedAt = millis();
  uint32_t frames = 0, statsAt = streamStartedAt, lastValid = streamStartedAt;
  uint32_t oversized = 0;
  bool firstSent = false;
  while (cameraEnabled.load() && !streamStopRequested.load() && generation == cameraStreamGeneration.load() &&
         WiFi.status() == WL_CONNECTED) {
    const uint32_t started = millis();
    size_t length = 0;
    LocalDetection local;
    uint32_t age = 0, capturedAt = 0;
    bool detectionCandidate = false;
    bool tagged = takeDetection(copy, length, local, generation, age);
    if (!tagged) {
      if (!detectAvailable.load()) local.count = -2; // model unavailable/starting
      CameraGuard guard(1200);
      if (!guard.locked()) { result = ESP_ERR_TIMEOUT; break; }
      if (!cameraEnabled.load() || generation != cameraStreamGeneration.load()) break;
      camera_fb_t *frame = esp_camera_fb_get();
      if (!frame) { result = ESP_FAIL; cameraSleepPending.store(true); break; }
      if (frame->len <= MAX_STREAM_JPEG_BYTES && frame->len >= 4) {
        length = frame->len; memcpy(copy, frame->buf, length);
        capturedAt = millis();
        cameraLastFrame.store(capturedAt); lastValid = capturedAt;
        detectionCandidate = frame->width == DETECT_W && frame->height == DETECT_H &&
                             frame->format == PIXFORMAT_JPEG;
      } else {
        // Drop intact oversized JPEG and ask sensor for stronger compression.
        ++oversized;
        if (oversized == 1 || oversized % 20 == 0)
          Serial.printf("[MJPEG] Dropped JPEG: %u bytes (limit %u)\n",
                        unsigned(frame->len), unsigned(MAX_STREAM_JPEG_BYTES));
        sensor_t *sensor = esp_camera_sensor_get();
        if (sensor && sensor->status.quality < 40) sensor->set_quality(sensor, sensor->status.quality + 2);
      }
      esp_camera_fb_return(frame);
    } // Camera mutex released BEFORE slow socket transmission.
    if (length) {
      char part[256];
      const int count = snprintf(part, sizeof(part),
          "\r\n--LabSyncFrameBoundary\r\nContent-Type: image/jpeg\r\nContent-Length: %u\r\n"
          "X-Lab-Face: %d,%d,%d,%d,%d,%u,%lu\r\n\r\n", unsigned(length),
          local.count, local.x, local.y, local.w, local.h, local.score, (unsigned long)age);
      if (count <= 0 || count >= static_cast<int>(sizeof(part))) { result = ESP_FAIL; break; }
      result = httpd_resp_send_chunk(req, part, count);
      if (result == ESP_OK) result = httpd_resp_send_chunk(req, reinterpret_cast<const char *>(copy), length);
      if (result != ESP_OK) break;
      ++frames;
      // Send live video first; expensive model startup never blocks the first
      // JPEG. Once ready, sample the exact unmodified JPEG just transmitted.
      if (!firstSent) {
        firstSent = true;
        Serial.printf("[MJPEG] First JPEG sent after %lu ms (%u bytes)\n",
                      (unsigned long)(millis() - streamStartedAt), unsigned(length));
        if (!initFaceDetector()) Serial.println("[LOCAL-FACE] Detector unavailable; preview continues");
      }
      if (!tagged && detectionCandidate && cameraEnabled.load() &&
          !streamStopRequested.load() && generation == cameraStreamGeneration.load())
        queueDetection(copy, length, generation, capturedAt);
      // Successful delivery proves a live client: renew the existing 25-second lease.
      cameraLastLease.store(millis());
      lastValid = millis();
    }
    if (uint32_t(millis() - lastValid) >= 6000) { result = ESP_FAIL; cameraSleepPending.store(true); break; }
    const uint32_t now = millis();
    if (uint32_t(now - statsAt) >= 5000) {
      Serial.printf("[MJPEG] send=%.1f fps dropped=%lu heap=%u psram=%u\n",
                    frames * 1000.0f / (now - statsAt), (unsigned long)oversized,
                    ESP.getFreeHeap(), ESP.getFreePsram());
      statsAt = now; frames = 0; oversized = 0;
    }
    const uint32_t elapsed = millis() - started;
    vTaskDelay(pdMS_TO_TICKS(elapsed < MJPEG_FRAME_INTERVAL_MS ? MJPEG_FRAME_INTERVAL_MS - elapsed : 1));
  }
  free(copy);
  if (result == ESP_OK) httpd_resp_send_chunk(req, nullptr, 0);
  else Serial.printf("[MJPEG] Session ended: %s\n", esp_err_to_name(result));
  streamClientActive.store(false);
  return result;
}

bool startStreamServer() {
  if (streamServer) return true;
  httpd_config_t config = HTTPD_DEFAULT_CONFIG();
  config.server_port = 81;
  config.ctrl_port = 32769;
  config.max_uri_handlers = 2;
  config.max_open_sockets = 2;
  config.lru_purge_enable = true;
  // Match the reference's bounded socket waits so an abandoned stream is
  // less likely to delay a new client after the next camera wake.
  // Core 0 handles streaming; the low-priority face worker runs on core 1.
  config.core_id = 0;
  config.send_wait_timeout = 5;
  config.recv_wait_timeout = 5;
  config.stack_size = 6144;
  if (httpd_start(&streamServer, &config) != ESP_OK) return false;
  streamUri.uri = "/stream";
  streamUri.method = HTTP_GET;
  streamUri.handler = streamHandler;
  if (httpd_register_uri_handler(streamServer, &streamUri) != ESP_OK) {
    httpd_stop(streamServer);
    streamServer = nullptr;
    return false;
  }
  Serial.println("MJPEG server ready on port 81; controls stay on port 80");
  return true;
}

// ============================================================
// SEND TEXT RESPONSE
// ============================================================

esp_err_t sendText(httpd_req_t *req, const char *text)
{
  httpd_resp_set_type(req, "text/plain");

  httpd_resp_set_hdr(
      req,
      "Cache-Control",
      "no-store");

  httpd_resp_set_hdr(
      req,
      "Access-Control-Allow-Origin",
      "*");

  return httpd_resp_sendstr(req, text);
}

// ============================================================
// CALCULATE NETWORK BROADCAST IP
// ============================================================

IPAddress getBroadcastIP()
{
  IPAddress localIP = WiFi.localIP();
  IPAddress subnet = WiFi.subnetMask();

  IPAddress broadcast;

  for (int i = 0; i < 4; i++)
  {
    broadcast[i] =
        (localIP[i] & subnet[i]) |
        ((~subnet[i]) & 0xFF);
  }

  return broadcast;
}

// ============================================================
// START / RESTART UDP DISCOVERY
// ============================================================

void startUDP()
{
  if (WiFi.status() != WL_CONNECTED)
  {
    return;
  }

  if (udpStarted)
  {
    udp.stop();
    udpStarted = false;
  }

  if (udp.begin(CAMERA_UDP_LOCAL_PORT))
  {
    udpStarted = true;

    Serial.print("UDP discovery started on local port ");
    Serial.println(CAMERA_UDP_LOCAL_PORT);
  }
  else
  {
    Serial.println("UDP discovery failed to start");
  }
}

// ============================================================
// BROADCAST ESP32-CAM IP
// ============================================================

void broadcastCameraIP()
{
  if (WiFi.status() != WL_CONNECTED)
  {
    return;
  }

  if (!udpStarted)
  {
    startUDP();
  }

  if (!udpStarted)
  {
    return;
  }

  IPAddress broadcastIP = getBroadcastIP();

  String message =
      "espcam_ip=" + WiFi.localIP().toString();

  if (udp.beginPacket(broadcastIP, DISCOVERY_PORT))
  {
    udp.print(message);
    udp.endPacket();

    Serial.print("Broadcast: ");
    Serial.println(message);
  }
  else
  {
    Serial.println("UDP broadcast packet failed to start");
  }
}

// ============================================================
// CAMERA INITIALIZATION
// ============================================================

bool initializeCamera()
{
  if (cameraInitialized)
  {
    return true;
  }

  Serial.println("Waking OV2640...");

  // Disable WiFi modem sleep while capturing for faster JPEG transfer.
  WiFi.setSleep(false);

  // AI Thinker PWDN is active HIGH.
  // LOW = camera awake.
  pinMode(PWDN_GPIO_NUM, OUTPUT);
  digitalWrite(PWDN_GPIO_NUM, LOW);

  delay(150);

  camera_config_t config = {};

  config.ledc_channel = LEDC_CHANNEL_0;
  config.ledc_timer = LEDC_TIMER_0;

  config.pin_d0 = Y2_GPIO_NUM;
  config.pin_d1 = Y3_GPIO_NUM;
  config.pin_d2 = Y4_GPIO_NUM;
  config.pin_d3 = Y5_GPIO_NUM;
  config.pin_d4 = Y6_GPIO_NUM;
  config.pin_d5 = Y7_GPIO_NUM;
  config.pin_d6 = Y8_GPIO_NUM;
  config.pin_d7 = Y9_GPIO_NUM;

  config.pin_xclk = XCLK_GPIO_NUM;
  config.pin_pclk = PCLK_GPIO_NUM;
  config.pin_vsync = VSYNC_GPIO_NUM;
  config.pin_href = HREF_GPIO_NUM;

  config.pin_sccb_sda = SIOD_GPIO_NUM;
  config.pin_sccb_scl = SIOC_GPIO_NUM;

  config.pin_pwdn = PWDN_GPIO_NUM;
  config.pin_reset = RESET_GPIO_NUM;

  config.xclk_freq_hz = 20000000;
  config.pixel_format = PIXFORMAT_JPEG;

  // Keep original uploaded-code resolution: 320 x 240.
  config.frame_size = CAMERA_RESOLUTION;

  // ==========================================================
  // PSRAM CONFIGURATION
  // ==========================================================

  if (psramFound())
  {
    Serial.println("PSRAM detected");

    config.jpeg_quality = CAMERA_JPEG_QUALITY;
    // Reference configuration: one buffer, no continuous multi-buffer capture.
    config.fb_count = 1;
    config.fb_location = CAMERA_FB_IN_PSRAM;
    config.grab_mode = CAMERA_GRAB_WHEN_EMPTY;
  }
  else
  {
    Serial.println("PSRAM NOT detected");

    config.jpeg_quality = 15;
    config.fb_count = 1;
    config.fb_location = CAMERA_FB_IN_DRAM;
    config.grab_mode = CAMERA_GRAB_WHEN_EMPTY;
  }

  // ==========================================================
  // CAMERA INIT
  // ==========================================================

  esp_err_t error = esp_camera_init(&config);

  if (error != ESP_OK)
  {
    Serial.printf("Camera init failed: %s (0x%X), heap=%u\n",
                  esp_err_to_name(error), (unsigned int)error,
                  (unsigned int)ESP.getFreeHeap());

    digitalWrite(PWDN_GPIO_NUM, HIGH);

    cameraInitialized = false;
    cameraEnabled = false;

    // Restore the configured idle WiFi mode.
    WiFi.setSleep(ENABLE_IDLE_WIFI_MODEM_SLEEP);

    return false;
  }

  // ==========================================================
  // SENSOR SETTINGS
  // ==========================================================

  sensor_t *sensor = esp_camera_sensor_get();

  if (sensor != nullptr)
  {
    sensor->set_framesize(
        sensor,
        CAMERA_RESOLUTION);

    sensor->set_contrast(
        sensor,
        1);

    sensor->set_brightness(
        sensor,
        1);

    sensor->set_saturation(
        sensor,
        0);

    sensor->set_whitebal(
        sensor,
        1);

    sensor->set_exposure_ctrl(
        sensor,
        1);

    sensor->set_aec2(
        sensor,
        1);

    // Physical camera orientation.
    // Vertical flip disabled to correct the upside-down TFT image.
    sensor->set_vflip(
        sensor,
        0);

    // Keep left/right orientation unchanged.
    sensor->set_hmirror(
        sensor,
        0);
  }

  cameraInitialized = true;

  Serial.println("OV2640 initialized at 320 x 240");

  return true;
}

// ============================================================
// CAMERA POWER DOWN
// ============================================================

void sleepCamera()
{
  Serial.println("Putting OV2640 into low-power standby...");

  cameraEnabled = false;
  digitalWrite(FLASH_LED_PIN, LOW);

  if (cameraInitialized)
  {
    // Release camera driver, XCLK, DMA and frame buffers.
    esp_camera_deinit();

    cameraInitialized = false;

    delay(30);
  }

  pinMode(PWDN_GPIO_NUM, OUTPUT);
  digitalWrite(PWDN_GPIO_NUM, HIGH);

  // Keep the HTTP wake channel, UDP and mDNS available.
  WiFi.setSleep(ENABLE_IDLE_WIFI_MODEM_SLEEP);

  Serial.println("Camera state: SLEEP");
}

// ============================================================
// ROOT HANDLER
// ============================================================

esp_err_t rootHandler(httpd_req_t *req)
{
  return sendText(
      req,
      "LabSync ESP32-CAM\n"
      "\n"
      "Resolution: 320x240\n"
      "mDNS: esp32cam.local\n"
      "UDP discovery: espcam_ip=<DHCP_IP>\n"
      "\n"
      "GET /start\n"
      "GET /capture\n"
      "MJPEG http://<camera-ip>:81/stream\n"
      "GET /stop\n"
      "GET /status\n");
}

// ============================================================
// START HANDLER
// ============================================================

esp_err_t startHandler(httpd_req_t *req)
{
  CameraGuard guard;
  if (!guard.locked()) {
    httpd_resp_set_status(req, "503 Service Unavailable");
    return sendText(req, "CAMERA_BUSY");
  }
  streamStopRequested.store(false);
  cameraLastLease.store(millis());
  cameraSleepPending.store(false);
  Serial.println("Received /start");
  const unsigned long startedAt = millis();

  // A retry after a lost HTTP reply must not flush more frames.
  if (cameraInitialized && cameraEnabled)
  {
    return sendText(req, "CAMERA_ON");
  }

  if (!initializeCamera())
  {
    httpd_resp_set_status(req, "500 Internal Server Error");
    return sendText(req, "CAMERA_INIT_FAILED");
  }

  // Validate ONE frame. The driver can wait seconds for a frame.
  // Never report ACTIVE when the sensor initializes but produces no image.
  Serial.printf("[WAKE] Sensor initialization took %lu ms\n", millis() - startedAt);
  const uint32_t firstFrameAt = millis();
  camera_fb_t *firstFrame = esp_camera_fb_get();
  if (firstFrame == nullptr)
  {
    Serial.println("Wake failed: sensor initialized but no frame arrived");
    sleepCamera();
    httpd_resp_set_status(req, "500 Internal Server Error");
    return sendText(req, "CAMERA_FRAME_FAILED");
  }
  esp_camera_fb_return(firstFrame);
  cameraEnabled = true;
  cameraLastLease.store(millis());
  cameraLastFrame.store(millis());

  Serial.printf("[WAKE] First-frame wait %lu ms\n", (unsigned long)(millis() - firstFrameAt));
  Serial.printf("Camera ACTIVE, wake took %lu ms\n", millis() - startedAt);
  return sendText(req, "CAMERA_ON");
}

// ============================================================
// STOP HANDLER
// ============================================================

esp_err_t stopHandler(httpd_req_t *req) {
  // Signal the streaming task first; it exits after its current bounded send.
  cameraStreamGeneration.fetch_add(1);
  streamStopRequested.store(true);
  cameraEnabled.store(false);
  cameraSleepPending.store(true);
  CameraGuard guard(1200);
  if (!guard.locked()) {
    httpd_resp_set_status(req, "503 Service Unavailable");
    return sendText(req, "CAMERA_BUSY");
  }
  sleepCamera();
  cameraSleepPending.store(false);
  return sendText(req, "CAMERA_SLEEP");
}

// ============================================================
// STATUS HANDLER
// ============================================================

esp_err_t statusHandler(httpd_req_t *req)
{
  if (cameraEnabled && cameraInitialized && !cameraSleepPending.load() &&
      uint32_t(millis() - cameraLastFrame.load()) < CAMERA_IDLE_TIMEOUT_MS)
  {
    return sendText(
        req,
        "ACTIVE");
  }

  return sendText(
      req,
      "SLEEP");
}

// ============================================================
// CAPTURE HANDLER
// ============================================================

esp_err_t captureHandler(httpd_req_t *req) {
  uint8_t *copy = nullptr; size_t length = 0;
  {
    CameraGuard guard(1200);
    if (!guard.locked()) { httpd_resp_set_status(req, "503 Service Unavailable"); return sendText(req, "CAMERA_BUSY"); }
    if ((!cameraInitialized.load() || !cameraEnabled.load()) && !initializeCamera()) {
      httpd_resp_set_status(req, "500 Internal Server Error"); return sendText(req, "CAMERA_INIT_FAILED");
    }
    camera_fb_t *frame = esp_camera_fb_get();
    if (!frame) { sleepCamera(); httpd_resp_set_status(req, "500 Internal Server Error"); return sendText(req, "CAMERA_FRAME_FAILED"); }
    length = frame->len;
    copy = static_cast<uint8_t *>(heap_caps_malloc(length, psramFound() ? MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT : MALLOC_CAP_8BIT));
    if (copy) memcpy(copy, frame->buf, length);
    esp_camera_fb_return(frame);
    cameraEnabled.store(true); cameraLastLease.store(millis()); cameraLastFrame.store(millis());
    streamStopRequested.store(false);
  }
  if (!copy) { httpd_resp_set_status(req, "503 Service Unavailable"); return sendText(req, "CAPTURE_MEMORY_LOW"); }
  httpd_resp_set_type(req, "image/jpeg");
  httpd_resp_set_hdr(req, "Cache-Control", "no-store");
  httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
  const esp_err_t result = httpd_resp_send(req, reinterpret_cast<const char *>(copy), length);
  free(copy); return result;
}

// ============================================================
// FLASH LED HANDLER (GPIO 4)
// ============================================================

esp_err_t flashHandler(httpd_req_t *req)
{
  char buf[32];
  size_t buf_len = sizeof(buf);
  if (httpd_req_get_url_query_str(req, buf, buf_len) == ESP_OK)
  {
    char val[8];
    if (httpd_query_key_value(buf, "val", val, sizeof(val)) == ESP_OK)
    {
      int state = atoi(val);
      digitalWrite(FLASH_LED_PIN, state > 0 ? HIGH : LOW);
      return sendText(req, state > 0 ? "FLASH_ON" : "FLASH_OFF");
    }
  }
  // Toggle if no query param
  int currentState = digitalRead(FLASH_LED_PIN);
  digitalWrite(FLASH_LED_PIN, currentState ? LOW : HIGH);
  return sendText(req, currentState ? "FLASH_OFF" : "FLASH_ON");
}

// ============================================================
// HTTP SERVER
// ============================================================

bool startHttpServer()
{
  if (cameraServer != nullptr)
  {
    return true;
  }

  httpd_config_t config = HTTPD_DEFAULT_CONFIG();

  config.server_port = 80;
  config.max_uri_handlers = 8;
  // A QVGA JPEG is sent as one HTTP response. Two seconds can expire midway
  // through that response on a congested Wi-Fi link, yielding a truncated
  // JPEG at the main ESP32. Keep this above its 5-second capture read timeout.
  config.send_wait_timeout = 10;
  config.recv_wait_timeout = 3;
  config.lru_purge_enable = true;

  if (httpd_start(&cameraServer, &config) != ESP_OK)
  {
    Serial.println("HTTP server failed");

    cameraServer = nullptr;

    return false;
  }

  rootUri.uri = "/";
  rootUri.method = HTTP_GET;
  rootUri.handler = rootHandler;
  rootUri.user_ctx = nullptr;

  startUri.uri = "/start";
  startUri.method = HTTP_GET;
  startUri.handler = startHandler;
  startUri.user_ctx = nullptr;

  stopUri.uri = "/stop";
  stopUri.method = HTTP_GET;
  stopUri.handler = stopHandler;
  stopUri.user_ctx = nullptr;

  statusUri.uri = "/status";
  statusUri.method = HTTP_GET;
  statusUri.handler = statusHandler;
  statusUri.user_ctx = nullptr;

  captureUri.uri = "/capture";
  captureUri.method = HTTP_GET;
  captureUri.handler = captureHandler;
  captureUri.user_ctx = nullptr;

  httpd_register_uri_handler(
      cameraServer,
      &rootUri);

  httpd_register_uri_handler(
      cameraServer,
      &startUri);

  httpd_register_uri_handler(
      cameraServer,
      &stopUri);

  httpd_register_uri_handler(
      cameraServer,
      &statusUri);

  httpd_register_uri_handler(
      cameraServer,
      &captureUri);

  flashUri.uri = "/flash";
  flashUri.method = HTTP_GET;
  flashUri.handler = flashHandler;
  flashUri.user_ctx = nullptr;

  httpd_register_uri_handler(
      cameraServer,
      &flashUri);

  Serial.println("HTTP server started");

  return true;
}

// ============================================================
// BACKEND DYNAMIC IP REGISTRATION
// ============================================================

void registerCameraWithBackend()
{
  if (!ENABLE_BACKEND_REGISTRATION)
  {
    return;
  }

  if (WiFi.status() != WL_CONNECTED)
  {
    return;
  }

  String backend = SERVER_URL;
  if (!backend.startsWith("http://") && !backend.startsWith("https://"))
  {
    Serial.println("Backend camera registration skipped: configure SERVER_URL");
    return;
  }

  String localIp = WiFi.localIP().toString();

  Serial.print("Announcing dynamic camera IP (");
  Serial.print(localIp);
  Serial.println(") to backend...");

  String registerUrl =
      String(SERVER_URL) + "/api/esp32/register-camera";

  String payload =
      "{\"roomId\":\"" + String(ROOM_ID) +
      "\",\"ip\":\"" + localIp + "\"}";

  int httpCode = -1;

  HTTPClient http;
  http.setConnectTimeout(3000);
  http.setTimeout(5000);

  if (registerUrl.startsWith("https://"))
  {
    WiFiClientSecure secureClient;

    // Temporary development mode: TLS certificate is not verified.
    secureClient.setInsecure();
    secureClient.setHandshakeTimeout(5);

    if (http.begin(secureClient, registerUrl))
    {
      http.addHeader(
          "Content-Type",
          "application/json");

      httpCode = http.POST(payload);

      http.end();
    }
  }
  else
  {
    WiFiClient client;

    if (http.begin(client, registerUrl))
    {
      http.addHeader(
          "Content-Type",
          "application/json");

      httpCode = http.POST(payload);

      http.end();
    }
  }

  if (httpCode >= 200 && httpCode < 300)
  {
    Serial.printf(
        "Dynamic camera IP registered to backend (HTTP %d): %s\n",
        httpCode,
        localIp.c_str());
  }
  else
  {
    Serial.printf(
        "Backend IP registration failed (HTTP code %d)\n",
        httpCode);
  }
}

// ============================================================
// MDNS
// ============================================================

bool startMDNS()
{
  if (WiFi.status() != WL_CONNECTED)
  {
    return false;
  }

  if (mdnsRunning)
  {
    return true;
  }

  if (!MDNS.begin(MDNS_HOSTNAME))
  {
    Serial.println("mDNS failed");

    mdnsRunning = false;

    return false;
  }

  MDNS.addService(
      "http",
      "tcp",
      80);

  mdnsRunning = true;

  Serial.println("mDNS ready:");
  Serial.println("http://esp32cam.local");

  return true;
}

// ============================================================
// WIFI
// ============================================================

void connectWiFi() {
  WiFi.mode(WIFI_STA); WiFi.setAutoReconnect(true); WiFi.setSleep(false);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  lastCameraReconnect = millis();
  Serial.println("[WIFI] Connection requested; local startup continues");
}

// ============================================================
// SETUP
// ============================================================

void processCameraLease() {
  if (!udpStarted) return;
  for (unsigned count = 0; count < 4 && udp.parsePacket() > 0; ++count) {
    char packet[100];
    const int length = udp.read(packet, sizeof(packet) - 1);
    if (length < 1) continue;
    packet[length] = '\0';
    if (String(packet) == "espcam_keepalive=" + String(ROOM_ID)) cameraLastLease.store(millis());
  }
}

void maintainCameraStandby() {
  if (cameraEnabled.load() && (WiFi.status() != WL_CONNECTED ||
      uint32_t(millis() - cameraLastLease.load()) >= CAMERA_IDLE_TIMEOUT_MS)) {
    cameraSleepPending.store(true);
  }
  if (!cameraSleepPending.load()) return;
  streamStopRequested.store(true); cameraEnabled.store(false);
  cameraStreamGeneration.fetch_add(1);
  CameraGuard guard(30);
  if (guard.locked()) {
    sleepCamera(); cameraSleepPending.store(false);
    Serial.println("[CAM] Standby: stop request, lost client lease, or capture failure");
  }
}

void cameraRegistrationWorker(void *parameter) {
  (void)parameter;
  for (;;) {
    if (cameraRegistrationRequested.exchange(false) && WiFi.status() == WL_CONNECTED)
      registerCameraWithBackend();
    delay(200);
  }
}

void setup() {
  pinMode(PWDN_GPIO_NUM, OUTPUT); digitalWrite(PWDN_GPIO_NUM, HIGH);
  pinMode(FLASH_LED_PIN, OUTPUT); digitalWrite(FLASH_LED_PIN, LOW);
  Serial.begin(115200); delay(700);
  Serial.printf("[BOOT] ESP32-CAM reset reason=%d heap=%u\n", int(esp_reset_reason()), ESP.getFreeHeap());
  cameraMutex = xSemaphoreCreateMutex();
  if (!cameraMutex) { Serial.println("[FAULT] Camera mutex; retrying via restart"); delay(3000); ESP.restart(); }
  cameraEnabled.store(false); cameraInitialized.store(false);
  WiFi.mode(WIFI_STA);
  bool serversReady = false;
  for (unsigned attempt = 0; attempt < 3; ++attempt) {
    if (startHttpServer() && startStreamServer()) { serversReady = true; break; }
    delay(300);
  }
  if (!serversReady) { Serial.println("[FAULT] HTTP startup; restarting"); delay(3000); ESP.restart(); }
  connectWiFi();
  // The registration task is optional; local camera service must remain usable.
  if (xTaskCreate(cameraRegistrationWorker, "camRegister", 8192, nullptr, 1, &cameraRegistrationTask) != pdPASS) {
    cameraRegistrationTask = nullptr; Serial.println("[WARN] Registration worker unavailable; local discovery still active");
  }
  Serial.println("[BOOT] Local services started; camera sensor asleep");
}

void loop() {
  const uint32_t now = millis();
  static bool wasConnected = false;
  const bool connected = WiFi.status() == WL_CONNECTED;
  if (!connected) {
    if (wasConnected) {
      if (udpStarted) { udp.stop(); udpStarted = false; }
      if (mdnsRunning) { MDNS.end(); mdnsRunning = false; }
      Serial.println("[WIFI] Disconnected");
    }
    if (uint32_t(now - lastCameraReconnect) >= 5000) {
      lastCameraReconnect = now; WiFi.reconnect();
    }
  } else {
    if (!wasConnected) {
      espcam_ip = WiFi.localIP().toString(); startUDP(); startMDNS(); broadcastCameraIP();
      cameraRegistrationRequested.store(true); lastDynamicIpRegister = now;
      Serial.println("[WIFI] Camera connected: " + espcam_ip);
    }
    processCameraLease();
    if (uint32_t(now - lastBroadcast) >= BROADCAST_INTERVAL) { lastBroadcast = now; broadcastCameraIP(); }
    if (uint32_t(now - lastDynamicIpRegister) >= DYNAMIC_IP_REFRESH_INTERVAL_MS) {
      lastDynamicIpRegister = now; cameraRegistrationRequested.store(true);
    }
  }
  wasConnected = connected;
  maintainCameraStandby();
  delay(30);
}
