#!/bin/bash
# Remove only the Python engine (keeps Haptics) by restoring the snapshot wire-python.sh took.
echo "Rolling back the Python engine only..."
PROJ=ios/App
if [ -d /tmp/wl-py-snap/App.xcodeproj ]; then
  rm -rf $PROJ/App.xcodeproj
  cp -R /tmp/wl-py-snap/App.xcodeproj $PROJ/App.xcodeproj
  cp -f /tmp/wl-py-snap/capacitor.config.json $PROJ/App/capacitor.config.json
fi
rm -rf $PROJ/Python.xcframework $PROJ/pyapp $PROJ/App/PythonHostPlugin.swift
rm -f .python_wired
