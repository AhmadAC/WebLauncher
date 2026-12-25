#!/bin/bash
# Remove the optional native extras (Haptics, Python engine) and restore the project from the snapshot.
echo "Rolling back optional native extras..."
if [ -d /tmp/wl-backup/App.xcodeproj ]; then
  rm -rf ios/App/App.xcodeproj
  cp -R /tmp/wl-backup/App.xcodeproj ios/App/App.xcodeproj
  cp -f /tmp/wl-backup/capacitor.config.json ios/App/App/capacitor.config.json
fi
rm -f ios/App/App/HapticsPlugin.swift ios/App/App/PythonHostPlugin.swift ios/App/App/YTLoginPlugin.swift ios/App/App/LidarScanPlugin.swift
rm -rf ios/App/Python.xcframework ios/App/pyapp
rm -f .native_extras_applied .python_wired
