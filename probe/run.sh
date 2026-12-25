for d in emulator-5554 emulator-5556; do adb -s $d root; sleep 3; adb -s $d wait-for-device; adb -s $d shell 'for s in window_animation_scale transition_animation_scale animator_duration_scale; do settings put global $s 0; done; settings put system screen_off_timeout 1800000; ip -4 -o addr show wlan0'; done
echo START
for d in emulator-5554 emulator-5556; do bash probe/retarget.sh $d; done
adb -s emulator-5554 shell dumpsys package com.android.chrome | grep -q targetSdk=37 || { echo NOT CHANGED; exit 0; }
timeout 900 node probe/app.mjs emulator-5554 emulator-5556 wifi
timeout 120 node probe/hotspot.mjs emulator-5554 emulator-5556
timeout 700 node probe/app.mjs emulator-5554 emulator-5556 hotspot
true
