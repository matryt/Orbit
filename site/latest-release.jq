# Tag of the newest complete release, from the GitHub list of releases. Fails (jq -e) without one.
[ .[]
  | select((.draft or .prerelease) | not)
  | select(.tag_name | test("^v[0-9]+\\.[0-9]+\\.[0-9]+$"))
  | (.tag_name | ltrimstr("v")) as $v
  | [.assets[].name] as $files
  | select([
      "Orbit_\($v)_x64-setup.exe",
      "Orbit_\($v)_aarch64.dmg",
      "Orbit_\($v)_amd64.AppImage",
      "Orbit_\($v)_amd64.deb",
      "Orbit-\($v)-1.x86_64.rpm"
    ] - $files == [])
]
| max_by(.tag_name | ltrimstr("v") | split(".") | map(tonumber))
| .tag_name // empty
