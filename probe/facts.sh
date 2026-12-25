#!/bin/bash
# What this image is, and what it can do. $1 and $2: two emulators.
A="adb -s $1"; B="adb -s $2"; C=com.android.chrome
say() { echo; echo "##### $*"; }
run() { echo "\$ $*"; timeout 60 "$@" 2>&1 | tr -d '\r' | head -${N:-40}; }
say versions; for d in "$A" "$B"; do run $d shell "getprop ro.build.fingerprint; getprop ro.build.version.sdk; getprop ro.build.type"; done
emulator -version 2>&1 | head -2
run $A shell "dumpsys package $C | grep -E 'versionName|targetSdk|versionCode'"
run $A shell "dumpsys package $C | grep -i -E 'LOCAL_NETWORK|NEARBY|CAMERA|FINE_LOCATION|requested permissions|runtime permissions'"
run $A shell "pm list permissions -f -g | grep -i -B3 -A6 LOCAL_NETWORK"
run $A shell "pm list packages -U | grep chrome; cmd package list packages --apex-only --show-versioncode | grep -i -E 'tether|wifi|permission'"
say compat; run $A shell "dumpsys platform_compat | grep -i -E 'LOCAL_NETWORK|LOCALNET'"
say grant and revoke; for x in grant revoke; do run $A shell "pm $x $C android.permission.ACCESS_LOCAL_NETWORK; echo exit \$?"; run $A shell "dumpsys package $C | grep -i LOCAL_NETWORK"; done
run $A shell "appops get $C | grep -i -E 'local|nearby'"
say networks; for d in "$A" "$B"; do run $d shell "ip -o addr; ip rule | head -30; ip route show table all | grep -v local | head -20"; run $d shell "cmd wifi status"; done
run $A shell "dumpsys connectivity | grep -E 'NetworkAgentInfo|LinkAddresses' | cut -c1-500"
run $A shell "dumpsys connectivity trafficcontroller | grep -i -A12 'local.*net'"
say between the emulators; bip=$($B shell "ip -4 -o addr show wlan0" | awk '{print $4}' | cut -d/ -f1); echo "B wlan0: $bip"; run $A shell "ping -c 3 -W 2 $bip"
say hotspot commands; N=400 run $A shell "cmd wifi help | grep -i -A9 -E 'softap|lohs|connect-network'"; run $A shell "cmd tethering help; cmd connectivity help | head -30"
say start hotspot; run $A shell "cmd wifi start-softap beehive wpa2 honeyhoney"; sleep 12; run $A shell "ip -o addr; dumpsys tethering | head -60"; run $A shell "dumpsys wifi | grep -i -E 'softap|SapState|apState|hwsim' | head -20"
run $A shell "cmd wifi status"
say second phone joins it; run $B shell "cmd wifi connect-network beehive wpa2 honeyhoney"; sleep 15; run $B shell "cmd wifi status; ip -o -4 addr; cmd wifi list-scan-results"
gw=$($B shell "ip route show table all" | grep "default via.*wlan" | awk '{print $3}' | head -1); echo "gateway $gw"; run $B shell "ping -c 3 -W 2 $gw"
