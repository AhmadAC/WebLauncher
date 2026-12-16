#!/bin/bash
# Snapshot the generated Xcode project so optional native extras can be rolled back if the build fails.
set -e
rm -rf /tmp/wl-backup && mkdir -p /tmp/wl-backup
cp -R ios/App/App.xcodeproj /tmp/wl-backup/App.xcodeproj
cp ios/App/App/capacitor.config.json /tmp/wl-backup/capacitor.config.json
touch .native_extras_applied
echo "Snapshot saved; extras can be rolled back."
