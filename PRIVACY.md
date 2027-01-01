# Orbit Privacy Policy

**Last updated:** January 1, 2027

Orbit is a free, open-source desktop client for SFTP, S3-compatible storage and Kubernetes containers. This policy covers the Orbit desktop application on Windows, macOS and Linux.

## Summary

- Orbit runs on your computer. There is no Orbit account and no Orbit server.
- The Orbit developer does not receive your credentials, connection profiles, files or usage data.
- Orbit contains no telemetry, analytics, advertising or automatic crash reporting.
- Orbit sends data to the servers and storage services **you** choose, and contacts GitHub to check for updates.

## Data stored on your computer

| Data | Where | How long |
| --- | --- | --- |
| Secrets you save: SSH passwords, SSH key passphrases, S3 secret access keys, rclone encryption passwords, bastion and proxy passwords, global proxy password | Your operating system's credential store: Windows Credential Manager, macOS Keychain, or the Linux Secret Service (GNOME Keyring, KWallet, KeePassXC) | Until you delete the connection profile or remove the entry from the credential store |
| Connection profiles: name, host, port, username, S3 endpoint, bucket, region and access key ID, path to your SSH key, bastion and proxy settings, Kubernetes context, namespace, and paths to your kubeconfig and `kubectl` | `connections.json` in the configuration folder | Until you delete the profile |
| Shared profile sources (file paths) and your local customizations of shared profiles | `shared_sources.json` and `overrides.json` in the configuration folder | Until you remove the source or reset the customization |
| Application settings: global proxy (without its password), text editor, history preferences | `network.json`, `editor.json` and `history_settings.json` in the configuration folder | Until you delete the application data |
| Action history, **only if you accept it**: type, date and outcome of your transfers and file operations, connection names, file paths and errors | `history.json` in the data folder | The last 100 actions by default (10 to 1000), until you clear it in the settings |
| Error logs: errors and connection steps. Secrets, URLs, servers, users, buckets and paths are masked before writing, but masking cannot catch everything | `orbit.log` and `crash.log` in the log folder | Up to 5 log files of 2 MB and 2 crash files of about 256 KB; the oldest are replaced |
| Interface preferences: theme, language, collapsed folders, number of simultaneous transfers, postponed updates | Local storage of the application's web view | Until you delete the application data |
| Files opened with "Edit locally" | `local-edit` in the cache folder | Deleted when you finish editing, disconnect or quit. Copies left by a crash or forced quit are deleted at the next launch |
| OpenSSH copies of PuTTY (`.ppk`) keys, created only at your initiative (see below) | `terminal-keys` in Orbit's key cache folder | **Kept until you delete them.** A copy is encrypted with your passphrase if the original key was, and unencrypted if the original was not |
| Partially downloaded files | Next to the destination you chose | Removed when you abandon the transfer or quit normally. A crash can leave one behind |
| Public host keys of SSH servers you accept | `~/.ssh/known_hosts`, shared with other SSH tools | Until you remove them |

**About PuTTY keys:** Orbit never converts a key on its own. A copy is created only when you choose to open a connection that uses a `.ppk` key in an external terminal, because the OpenSSH client run in that terminal cannot read this format. The copy stays on your computer, and your original key is not modified. If you do not use this feature with a `.ppk` key, no copy is created. You can delete the copies at any time; Orbit creates a new one the next time you use the feature.

Files you download are saved where you choose and remain there until you delete them. Orbit also reads your SSH keys, SSH configuration and local files when a feature you use needs them.

### Folder locations

| | Configuration folder | Data folder | Cache folder | Key cache folder | Log folder |
| --- | --- | --- | --- | --- | --- |
| Windows | `%APPDATA%\com.orbit.app` | `%APPDATA%\com.orbit.app` | `%LOCALAPPDATA%\com.orbit.app` | `%LOCALAPPDATA%\orbit` | `%LOCALAPPDATA%\com.orbit.app\logs` |
| macOS | `~/Library/Application Support/com.orbit.app` | `~/Library/Application Support/com.orbit.app` | `~/Library/Caches/com.orbit.app` | `~/Library/Caches/orbit` | `~/Library/Logs/Orbit` |
| Linux | `~/.config/com.orbit.app` | `~/.local/share/com.orbit.app` | `~/.cache/com.orbit.app` | `~/.cache/orbit` | `~/.local/share/com.orbit.app/logs` |

## Data sent over the network, and who receives it

### Servers and storage services you choose

When you connect, Orbit sends what is needed to authenticate and carry out your actions to the SFTP server or S3-compatible service you configured, and through any bastion or proxy you configured. This includes:

- your username and password, or proof that you hold your SSH key (the private key itself and its passphrase are not sent);
- your S3 access key ID and signatures computed from your secret access key (the secret key itself is not sent);
- the files you upload or edit, file paths, and commands such as rename, delete or change permissions.

For a Kubernetes connection, Orbit runs the `kubectl` installed on your computer with your kubeconfig. `kubectl` and its credential plugins contact your cluster and authenticate themselves; Orbit passes them the files and commands for your actions.

These operators also see your IP address. They handle your data under their own privacy policies, which Orbit does not control.

If you create a temporary S3 link, anyone who has it can access that file until it expires. Orbit does not send the link to anyone; you decide whether to share it.

### GitHub

Orbit contacts GitHub when it starts and about once an hour while it is running, to check for a new version. If you choose to install an update, it is downloaded from GitHub. GitHub receives your IP address and standard request information, including a generic application identifier. If you set a global proxy and use it for updates, these requests go through it. Orbit does not include your credentials, profiles or files in these requests. See the [GitHub Privacy Statement](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement).

There is currently no setting to turn off the automatic check. You can block Orbit's access to `api.github.com` with a firewall; connections to your servers will still work.

### Other applications on your computer

At your request, Orbit opens files in your text editor, connections in your terminal, and links in your browser. It can also use your SSH agent. Those applications have their own privacy practices.

Orbit does not sell your data or share it with anyone else.

## Security

- Saved secrets are kept in the operating system's credential store, not in Orbit's configuration files. Profile exports do not include them.
- SFTP connections are encrypted with SSH, and server host keys are verified.
- S3 connections use HTTPS by default. If you configure an `http://` endpoint, file contents and request details travel **unencrypted**.
- On macOS and Linux, locally edited files and converted keys are readable only by your user account. On Windows, they are protected by the permissions of your user profile.
- Configuration files are not encrypted. They contain connection details such as hosts and usernames.

No system is completely secure. To report a vulnerability, see the [security policy](https://github.com/matryt/Orbit/blob/main/SECURITY.md).

## Your choices and how to delete your data

- **One connection:** delete its profile in Orbit. Its saved secrets are deleted from the credential store too.
- **Customizations of a shared profile:** use *Reset* on that profile.
- **Local edit copies:** finish the edit, disconnect or quit Orbit.
- **Everything:** delete your connection profiles in Orbit first, so that their secrets are removed. Then quit Orbit and delete the folders listed above. On Windows, also check for `com.orbit.app` entries in Credential Manager; on Linux, also delete `~/.local/share/com.orbit.app`; on macOS, also delete `~/Library/WebKit/com.orbit.app`.

Uninstalling Orbit does not remove secrets from the credential store and may leave the folders above in place.

Because the developer holds none of this data, they cannot access, export or delete it for you. For data stored on a remote server or service, contact its operator.

## Information you send to the project

If you open an issue or a security report on GitHub, the project receives what you write there. Issues are public: remove hostnames, usernames and secrets from logs and screenshots before posting.

## Changes to this policy

Changes are published on this page with a new date. Previous versions are available in the [file history](https://github.com/matryt/Orbit/commits/main/PRIVACY.md).

## Contact

For privacy questions, open an issue at [github.com/matryt/Orbit/issues](https://github.com/matryt/Orbit/issues). Do not include sensitive information in a public issue.
