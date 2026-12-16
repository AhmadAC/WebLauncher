Embedded Python engine for Video Saver (yt-dlp on the iPhone)
==============================================================
How it fits together
  build-ipa.yml  -> plugins/python-ios/wire-python.sh downloads BeeWare's Python 3.13 iOS build, bundles
                    app/ (vs_ios.py, vs_pkgs.py, seed/ = yt-dlp + yt-dlp-ejs + yt-dlp-apple-webkit-jsi + certifi)
                    and adds the official "install_python" build phase to the Xcode project.
  PythonHostPlugin.swift (jsName "PythonHost") dlopen()s Python.framework, runs vs_ios.main() on a thread and
                    gives Python a native video+audio merge (AVFoundation) because iOS has no ffmpeg.
  vs_ios.py      -> HTTP engine on 127.0.0.1:8765 (same API as the PC server). Packages update from PyPI
                    into Application Support/VideoSaver/data/site.  Downloads go to Documents/VideoSaver.
  runtime.js     -> allow-lists PythonHost so apps in the loopback frame can start the engine.

Safety net
  If wiring Python fails, it rolls itself back. If the Xcode build fails while Haptics/Python are wired,
  the workflow runs unwire.sh and rebuilds without them (look for the ::warning:: lines in the log).

Debugging on the phone
  Video Saver > Setup > "Engine log" shows the engine log; a Python crash on start is reported there too.
