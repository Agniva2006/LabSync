# Google sign-in and ESP32 face recognition

## Cloud Run

The LabSync backend runs in project **labsync-iitkgp**, service **labsync**, region **asia-south1**.
Use [Cloud Run metrics](https://console.cloud.google.com/run/detail/asia-south1/labsync/observability/metrics?project=labsync-iitkgp) to monitor requests and latency. The app uses https://labsync-460952407297.asia-south1.run.app/api. Set the backend environment values on the Cloud Run revision. Keep device credentials and the JWT secret in Secret Manager.

## Google accounts

1. In one Google Cloud project, configure the OAuth consent screen and a Web application client. Add test accounts if the consent screen is in testing. For Flutter web, register the exact JavaScript origin including the port. Keep the client ID in `web/index.html` and the Flutter build setting aligned.
2. For Android, add a separate Android OAuth client for `com.labsync.iitkgp` and the SHA-1 of the signing certificate. For a stable CI APK, add GitHub Actions secrets `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`. Register the SHA-1 of that upload key in the Android OAuth client. Without those secrets CI falls back to a debug-signed APK, whose certificate may change between runners.
3. Flutter and the backend default to the LabSync Web client ID. To override it, update `web/index.html`, the Cloud Run `GOOGLE_WEB_CLIENT_ID` value, and the Flutter build setting (GitHub Actions repository variable for CI) together. No OAuth client secret belongs in the app. Google Sheets still needs its own service account.
4. For iOS, register the Runner bundle ID, set the Xcode build setting GOOGLE_REVERSED_CLIENT_ID to its reversed client ID and also pass --dart-define=GOOGLE_IOS_CLIENT_ID=YOUR_IOS_ID.

~~~sh
flutter pub get
flutter run
~~~

Everyone signs in with Google. Registration takes a name and department and uses only the verified Gmail or Google Workspace email. Existing admins can change a registered user's role in User Management. CSV imports accept Name, Email, Department, Role and Authorized Rooms. Imported accounts also require Google sign-in. Old sessions must sign in again.

## USERS migration

Normal reads hide legacy fields and derive missing UINs without erasing data. From backend, run **node scripts/migrate_users.js** with Sheets credentials to preview the account and cell counts. After checking the target, run **node scripts/migrate_users.js --apply YOUR_SPREADSHEET_ID** to apply and verify the migration. Restart the service to refresh its cached header map. The migration checks headers and unique IDs before applying one Sheets batch update. It replaces the old password column with UIN and clears legacy phone and mobile headers and values. Other columns keep their physical positions. Existing numeric UINs are preserved. Newly allocated IDs such as USR-001 receive UIN 100000001. Legacy custom IDs use a separate numeric prefix. UINs are stored as text to retain every digit. This does not erase Google Sheets version history.

Check that the service account has editor access and the USERS tab has userId, username, email, role, department, authorized_rooms, fingerprintId, faceDescriptor and faceStatus. Avoid edits or sorting during migration. Confirm the UIN header, absence of password and phone data, and existing roles after deployment. Never roll back to a password-writing backend against the migrated sheet.

See [Google token verification](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token) and the [Flutter Google sign-in plugin](https://pub.dev/packages/google_sign_in).

## Hardware rollout

Copy labsync_secrets.h.example to labsync_secrets.h in each sketch folder and fill in the Wi-Fi settings and TFT device secret. Keep that local header with the sketch when copying it into the Arduino IDE. Rotate credentials that were previously checked into Git.

Deploy the backend and firmware together. Use the updated Camera.ino on the camera and **Esp32_Updated_Enrollment_Restored.ino** on the TFT. Build the TFT sketch in its own matching sketch folder, separate from the older Esp32.ino. Keep device secrets and Wi-Fi credentials private. Set DEVICE_SECRETS to the generated JSON object mapping each device ID to its private secret, and DEVICE_ROOMS to the matching device-to-room JSON map. The TFT's DEVICE_ID and ROOM_ID must match those entries. Set ENFORCE_DEVICE_AUTH=true and use HTTPS. Set a private JWT_SECRET and replace any previously published keys. Changing JWT_SECRET signs out existing sessions.

The TFT sends the original 320×240 JPEG and faceBox as x,y,width,height,confidencePercent,count. For verification, `/api/esp32/fingerprint-verified` validates the stored fingerprint slot and room authorization, then returns a short-lived `authId`. The TFT includes that ID in the multipart upload and HMAC fields in this order: user ID, room ID, authId, faceBox and lowercase JPEG SHA-256 digest, separated by LF. Hardware face enrollment keeps the earlier signed fields: user ID, empty room ID, faceBox and JPEG digest. Keep the device clock synchronized. Old verification uploads without an authId will fail. The app directs dual authentication to the terminal. Check existing enrollments on the device and re-enroll if needed.

## Offline checks

From backend run npm ci and then node scripts/check_users_migration.js and node scripts/check_auth_face.js. Tests mock Google and Sheets, exercise signed multipart enrollment and verification with a local fixture, and report warm recognition times. They do not measure deployment latency, biometric accuracy or spoof resistance.
