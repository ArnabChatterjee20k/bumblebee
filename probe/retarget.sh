#!/bin/bash
# The Chrome of this image, but as an app for Android 17. Only on an emulator.
d="adb -s $1"; tools=$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1); w=$(mktemp -d)
[ -f ~/debug.keystore ] || keytool -genkeypair -keystore ~/debug.keystore -storepass android -keypass android -alias a -keyalg RSA -validity 9999 -dname CN=test 2>/dev/null
$d shell "ls -laR /product/app/Chrome /product/app/Chrome-Stub; cat /sys/fs/selinux/enforce"
put() { # local file, path on the phone
  $d push $1 /data/local/tmp/$(basename $2) >/dev/null
  $d shell "chmod 644 /data/local/tmp/$(basename $2); chcon u:object_r:system_file:s0 /data/local/tmp/$(basename $2); nsenter -t 1 -m -- mount --bind /data/local/tmp/$(basename $2) $2; ls -laZ $2"
}
change() { # in, out
  python3 probe/retarget.py $1 $w/mid.apk 37; $tools/zipalign -P 16 -f 4 $w/mid.apk $w/al.apk
  $tools/apksigner sign --ks ~/debug.keystore --ks-pass pass:android --out $2 $w/al.apk 2>/dev/null; ls -la $2
}
$d pull /product/app/Chrome/Chrome.apk.gz $w/ >/dev/null; gunzip $w/Chrome.apk.gz; mv $w/Chrome.apk $w/in.apk; change $w/in.apk $w/Chrome.apk; gzip -1 $w/Chrome.apk
stub=$($d shell "ls /product/app/Chrome-Stub/*.apk" | tr -d '\r'); $d pull $stub $w/stub-in.apk >/dev/null; change $w/stub-in.apk $w/stub.apk
put $w/Chrome.apk.gz /product/app/Chrome/Chrome.apk.gz; put $w/stub.apk $stub
$d shell "rm -rf /data/system/package_cache/*; setprop sys.boot_completed 0; stop; sleep 3; rm -rf /data/app/*/com.android.chrome-*; start"
for i in $(seq 90); do [ "$($d shell getprop sys.boot_completed | tr -d '\r')" = 1 ] && break; sleep 2; done; sleep 15
$d shell "input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard; dumpsys package com.android.chrome | grep -E 'targetSdk|LOCAL_NETWORK'"
$d logcat -d | grep -i -E "PackageManager.*chrome" | tail -12
