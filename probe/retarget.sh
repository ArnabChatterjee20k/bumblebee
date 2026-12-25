#!/bin/bash
# The Chrome of this image, but as an app for Android 17. Only on an emulator.
d="adb -s $1"; tools=$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1); w=$(mktemp -d)
[ -f ~/debug.keystore ] || keytool -genkeypair -keystore ~/debug.keystore -storepass android -keypass android -alias a -keyalg RSA -validity 9999 -dname CN=test 2>/dev/null
$d shell pm path com.android.chrome
$d shell "nsenter -t 1 -m -- true && echo nsenter ok; ls -la \$(dirname \$(pm path com.android.chrome | head -1 | cut -d: -f2))"
for p in $($d shell pm path com.android.chrome | tr -d '\r' | cut -d: -f2); do
  n=$(basename $p); $d pull $p $w/in-$n >/dev/null; python3 probe/retarget.py $w/in-$n $w/mid-$n 37
  $tools/zipalign -P 16 -f 4 $w/mid-$n $w/al-$n; $tools/apksigner sign --ks ~/debug.keystore --ks-pass pass:android --out $w/$n $w/al-$n
  $d push $w/$n /data/local/tmp/$n >/dev/null
  $d shell "chmod 644 /data/local/tmp/$n; chcon u:object_r:system_file:s0 /data/local/tmp/$n; nsenter -t 1 -m -- mount --bind /data/local/tmp/$n $p; ls -laZ $p"
done
$d shell "rm -rf /data/system/package_cache/*; setprop sys.boot_completed 0; stop; sleep 3; start"
for i in $(seq 90); do [ "$($d shell getprop sys.boot_completed | tr -d '\r')" = 1 ] && break; sleep 2; done; sleep 15
$d shell "input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard; dumpsys package com.android.chrome | grep -E 'targetSdk|LOCAL_NETWORK'"
$d logcat -d | grep -i -E "PackageManager.*chrome" | tail -5
