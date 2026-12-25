set -x
for d in emulator-5554 emulator-5556; do adb -s $d root; sleep 3; adb -s $d wait-for-device; adb -s $d shell id; adb -s $d shell 'for s in window_animation_scale transition_animation_scale animator_duration_scale; do settings put global $s 0; done; settings put system screen_off_timeout 1800000'; done
timeout 900 node probe/web.mjs emulator-5554 emulator-5556
timeout 500 node probe/hotspot.mjs emulator-5554 emulator-5556
true
