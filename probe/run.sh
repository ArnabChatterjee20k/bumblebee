for d in emulator-5554 emulator-5556; do adb -s $d root; sleep 3; adb -s $d wait-for-device; adb -s $d shell 'for s in window_animation_scale transition_animation_scale animator_duration_scale; do settings put global $s 0; done; settings put system screen_off_timeout 1800000; ip -4 -o addr show wlan0'; done
echo START
timeout 120 node probe/hotspot.mjs emulator-5554 emulator-5556
timeout 900 node probe/site.mjs emulator-5554 emulator-5556
true
