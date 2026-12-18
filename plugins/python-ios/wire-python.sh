#!/bin/bash
# Adds an embedded CPython + the Video Saver engine to the iOS project.
# Any failure rolls back only the Python parts and lets the build continue without them.
set -eE
PROJ=ios/App
rm -rf /tmp/wl-py-snap && mkdir -p /tmp/wl-py-snap
cp -R $PROJ/App.xcodeproj /tmp/wl-py-snap/App.xcodeproj
cp $PROJ/App/capacitor.config.json /tmp/wl-py-snap/capacitor.config.json
revert() {
  echo "::warning::Python engine could not be added (see log above). Continuing without it."
  rm -rf $PROJ/App.xcodeproj && cp -R /tmp/wl-py-snap/App.xcodeproj $PROJ/App.xcodeproj
  cp -f /tmp/wl-py-snap/capacitor.config.json $PROJ/App/capacitor.config.json
  rm -rf $PROJ/Python.xcframework $PROJ/pyapp $PROJ/App/PythonHostPlugin.swift
  exit 0
}
trap revert ERR

echo "== Locating the Python iOS support package"
# Wanted interpreter: newest CPython 3.14.x (BeeWare rebuilds the 3.14 support package for every patch release).
# If no 3.14 package is published, the build falls back to 3.13 and prints a warning instead of failing.
export PY_WANT=${PY_WANT:-3.14}
export PY_FALLBACK=${PY_FALLBACK:-3.13}
URL=$(python3 - <<'PY'
import json, os, re, sys, urllib.request
h = {'User-Agent': 'weblauncher-ci', 'Accept': 'application/vnd.github+json'}
if os.environ.get('GH_TOKEN'):
    h['Authorization'] = 'Bearer ' + os.environ['GH_TOKEN']
rels = json.load(urllib.request.urlopen(urllib.request.Request(
    'https://api.github.com/repos/beeware/Python-Apple-support/releases?per_page=100', headers=h)))
for ver in (os.environ['PY_WANT'], os.environ['PY_FALLBACK']):
    for r in rels:                                   # newest release first
        for a in r['assets']:
            if re.fullmatch(r'Python-' + re.escape(ver) + r'-iOS-support\..*\.tar\.gz', a['name']):
                if ver != os.environ['PY_WANT']:
                    print('::warning::No Python ' + os.environ['PY_WANT'] + ' iOS support package found, using ' + ver, file=sys.stderr)
                print(a['browser_download_url'])
                raise SystemExit
raise SystemExit('no Python ' + os.environ['PY_WANT'] + ' iOS support package found')
PY
)
echo "Downloading $URL"
rm -rf /tmp/pysupport && mkdir -p /tmp/pysupport
curl -fsSL "$URL" -o /tmp/pysupport.tar.gz
tar -xzf /tmp/pysupport.tar.gz -C /tmp/pysupport
test -d /tmp/pysupport/Python.xcframework
test -f /tmp/pysupport/Python.xcframework/build/utils.sh
rm -rf $PROJ/Python.xcframework && cp -R /tmp/pysupport/Python.xcframework $PROJ/Python.xcframework

echo "== Bundling the engine and its Python packages"
rm -rf $PROJ/pyapp && mkdir -p $PROJ/pyapp
cp plugins/python-ios/app/*.py $PROJ/pyapp/
python3 plugins/python-ios/app/vs_pkgs.py seed $PROJ/pyapp/seed
test -d "$(ls -d $PROJ/pyapp/seed/yt-dlp-* | head -1)/yt_dlp"
du -sh $PROJ/pyapp $PROJ/Python.xcframework

echo "== Wiring Xcode project"
PY_SRC=$(find plugins -name PythonHostPlugin.swift | head -1)
cp -f "$PY_SRC" $PROJ/App/PythonHostPlugin.swift
ruby << 'RUBY'
require 'xcodeproj'
project = Xcodeproj::Project.open('ios/App/App.xcodeproj')
target = project.targets.find { |t| t.name == 'App' } || project.targets.first
group = project.main_group.find_subpath('App', true)
unless group.files.any? { |f| f.path == 'PythonHostPlugin.swift' }
  target.add_file_references([group.new_file('PythonHostPlugin.swift')])
end

# Python.xcframework: weak-linked (the launcher still starts if it is ever missing) and embedded
fw = project.main_group.new_file('Python.xcframework')
link = target.frameworks_build_phase.add_file_reference(fw)
link.settings = { 'ATTRIBUTES' => ['Weak'] }
embed = target.copy_files_build_phases.find { |p| p.symbol_dst_subfolder_spec == :frameworks }
if embed.nil?
  embed = target.new_copy_files_build_phase('Embed Frameworks')
  embed.symbol_dst_subfolder_spec = :frameworks
end
bf = embed.add_file_reference(fw)
bf.settings = { 'ATTRIBUTES' => ['CodeSignOnCopy', 'RemoveHeadersOnCopy'] }

# the "app" folder (engine + packages) is copied into the bundle as a folder
appref = project.main_group.new_reference('pyapp')
appref.last_known_file_type = 'folder'
target.resources_build_phase.add_file_reference(appref)

# official CPython build phase: copies the stdlib and turns .so modules into frameworks
phase = target.new_shell_script_build_phase('Process Python libraries')
phase.shell_script = "set -ex\nexport EXPANDED_CODE_SIGN_IDENTITY=-\nexport EXPANDED_CODE_SIGN_IDENTITY_NAME=adhoc\nsource \"$PROJECT_DIR/Python.xcframework/build/utils.sh\"\ninstall_python Python.xcframework pyapp\n"
phase.always_out_of_date = '1'

target.build_configurations.each do |c|
  c.build_settings['ENABLE_USER_SCRIPT_SANDBOXING'] = 'NO'
  fsp = Array(c.build_settings['FRAMEWORK_SEARCH_PATHS'] || ['$(inherited)'])
  fsp << '$(PROJECT_DIR)' unless fsp.include?('$(PROJECT_DIR)')
  c.build_settings['FRAMEWORK_SEARCH_PATHS'] = fsp
end
project.save
puts 'Wired Python.xcframework, engine folder and PythonHostPlugin.swift'
RUBY

node -e "const fs=require('fs');const p='ios/App/App/capacitor.config.json';const c=JSON.parse(fs.readFileSync(p,'utf8'));c.packageClassList=c.packageClassList||[];if(!c.packageClassList.includes('PythonHostPlugin')){c.packageClassList.push('PythonHostPlugin');fs.writeFileSync(p,JSON.stringify(c,null,2));console.log('PythonHostPlugin added to packageClassList')}"
touch .python_wired
echo "== Python engine wired"
