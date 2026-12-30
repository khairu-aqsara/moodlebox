# MoodleDocks

> [!NOTE]
> **MoodleBox is now MoodleDocks.** A big thank you to Thom Rawson ([@tallthom](https://github.com/tallthom)) for the new name: "Docks" is short for Docker. The new name also keeps this app apart from [MoodleBox](https://moodlebox.net), the Moodle server for Raspberry Pi. Your existing projects and settings carry over, because the app keeps its data folders under the old name.

<div align="center">

![MoodleDocks Logo](image.png)

**A local Moodle environment for everyone**

</div>

---

## 📸 Screenshots

Click a title to show or hide its screenshot.

<details open>
<summary><b>Home screen</b></summary>
<br>

![MoodleDocks home screen with no projects](images/main.png)

</details>

<details>
<summary><b>Create a new project</b></summary>
<br>

![Create New Project dialog with Moodle version and ports](images/new-project.png)

</details>

<details>
<summary><b>First start: downloading Moodle</b></summary>
<br>

![Project row showing the Downloading Moodle step](images/project-init.png)

</details>

<details>
<summary><b>Project running</b></summary>
<br>

![Project row with Running status and Open Moodle button](images/moodle-running.png)

</details>

<details>
<summary><b>Settings: theme and workspace folder</b></summary>
<br>

![Settings dialog with theme and workspace folder](images/theme-and-workspace.png)

</details>

---

## 🎯 Overview

**MoodleDocks** is a cross-platform desktop application that simplifies local Moodle development environments. Set up a complete Moodle environment in under 5 minutes with zero Docker knowledge required.

---

## 📦 Prerequisites

- **Docker Desktop** (20.10+) - [Download](https://www.docker.com/products/docker-desktop)
- Ensure Docker is running before launching MoodleDocks

---

## 🧩 Supported Moodle Versions

| Version | Notes |
| ------- | ----- |
| **5.3** | LTS   |
| **5.2** |       |
| **5.1** |       |
| **4.5** | LTS   |

MoodleDocks installs the latest patch release of the version you choose (for example 5.2.4) when the project is first started. Existing projects stay on their release until you update them. See [Updating a Site](#updating-a-site).

Versions that are no longer supported by Moodle (such as 5.0) can't be selected for new projects, but existing projects on those versions still start.

### Development Version (main)

You can also install Moodle's **main** branch, the code of the next major version, to see and test it before it is released. Select **Show development versions** in Settings, and **main** appears in the version list of a new project and in **Check for updates**.

- Main changes every week and can break. Don't use it for a site that you want to keep.
- The first start installs the newest build. The project card shows a **Dev** label and the date of the build.
- **Check for updates** offers a newer build when there is one. The update works in the same way as for a point release, with a snapshot and an automatic restore.
- A site on the latest point release of 4.4 or later can be upgraded to main.
- A site on main stays there until a stable version comes out that is newer than its build. If the dialog offers both a stable version and a newer build of main, choose the stable version to leave main: after the newer build, the site can no longer move to it.
- Existing sites on main keep working when you turn the setting off.

---

## 🚀 Installation & Usage

### Option 1: Download Pre-built Release (Recommended)

Download the latest release for your platform:

- **Windows**: `moodledocks-{version}-setup.exe`
- **macOS**: `moodledocks-{version}.dmg`
- **Linux**: `moodledocks-{version}.AppImage` or `.deb`

#### ⚠️ macOS Warning: Unsigned App

MoodleDocks is currently **unsigned** and may be blocked by macOS Gatekeeper. If you see "MoodleDocks is damaged" error:

**Solution 1: Use Fix Script (Easiest)**

```bash
# Download and run the fix script:
curl -O https://raw.githubusercontent.com/khairu-aqsara/moodlebox/main/fix-macos-quarantine.sh
chmod +x fix-macos-quarantine.sh
./fix-macos-quarantine.sh
```

**Solution 2: Manual Command**

```bash
# After downloading the .dmg file, run this in Terminal:
xattr -cr ~/Downloads/moodledocks-*.dmg

# Then open the DMG normally
```

**Solution 3: After Installation**

1. Try to open the `.dmg` file (you'll see the "damaged" error)
2. Open **Terminal** and run:
   ```bash
   xattr -cr /Applications/MoodleDocks.app
   ```
3. Now launch MoodleDocks from Applications

**Solution 4: System Settings**

1. Try to open MoodleDocks
2. Go to **System Settings → Privacy & Security**
3. Click **Open Anyway** next to the blocked app message

After opening once, macOS will remember your choice and allow future launches.

### Option 2: Build from Source

```bash
# Clone the repository
git clone https://github.com/khairu-aqsara/moodlebox.git
cd moodlebox

# Install dependencies
npm install

# Regenerate icons (if updating icon design)
npm run icons

# Build for your platform
npm run build:win   # Windows
npm run build:mac   # macOS
npm run build:linux # Linux
```

Built applications are located in the `dist/` directory.

#### 🔧 Troubleshooting: Icon Not Updating

If the app icon doesn't update after rebuilding:

1. **Regenerate icons**:

   ```bash
   npm run icons
   ```

   This generates `build/icon-source.png` and then creates platform-specific icons.

2. **Clear Electron Builder cache**:

   ```bash
   # macOS/Linux
   npm run clean:cache

   # Windows
   npm run clean:cache:win
   ```

   Or manually delete:
   - **macOS**: `~/Library/Caches/electron-builder`
   - **Linux**: `~/.cache/electron-builder`
   - **Windows**: `%USERPROFILE%\AppData\Local\electron-builder`

3. **Rebuild**:
   ```bash
   npm run build:mac  # or build:win/build:linux
   ```

The icon files are located in `build/`:

- `icon.icns` - macOS (required)
- `icon.ico` - Windows (required)
- `icon.png` - Linux (required)
- `icon-source.png` - Source image (1024x1024 PNG)

---

## ⚡ Quick Start

1. **Ensure Docker Desktop is running**
2. **Launch MoodleDocks**
3. **Click the round button** in the bottom-right corner, then **New Project** (or **Create Your First Project** if the list is empty)
4. **Enter a project name** and select a Moodle version
5. **Click "Create Project"**, then click **Start Project** (▶) on the new project card
6. **Wait ~3-5 minutes** on first start while Moodle is downloaded and installed
7. **Click Open Moodle** (↗) when the status shows "Running"
8. **Login** with default credentials:
   - Username: `admin`
   - Password: `admin`

---

## 🎁 What Every New Site Includes

- Admin account: `admin` / `admin`
- A sample course to explore
- phpMyAdmin for the database
- Cron running every minute
- Web services for the Moodle app enabled
- Moodle's password policy enabled (it applies to new passwords, so `admin` / `admin` keeps working)
- A clean System status report: the only Security checks warnings are the ones expected on a local site (HTTPS cookies, writable config.php, backup of user data)

---

## 🛠️ Development

### Prerequisites

- Node.js 18+ (LTS recommended)
- Docker Desktop running

### Setup

```bash
# Install dependencies
npm install

# Run type checking
npm run typecheck

# Run linter
npm run lint

# Format code
npm run format
```

### Build Commands

```bash
npm run build        # Build for all platforms
npm run build:win    # Windows only
npm run build:mac    # macOS only
npm run build:linux  # Linux only
npm run build:unpack # Unpacked directory (faster for testing)
```

---

## 📖 Usage

### Managing Projects

- **Start**: Click Play button (▶) on project card
- **Stop**: Click Stop button (■) on project card
- **Delete**: Click Delete button (🗑) - removes all project files and containers
- **Open Moodle**: Launches Moodle site in browser
- **Open phpMyAdmin**: Launches database management tool
- **Open Folder**: Opens project directory in file explorer
- **View Logs**: Shows the log of the last start or update
- **Check for updates** (↑): Updates the site to the latest point release, or upgrades it to a newer Moodle version
- **Snapshot** (camera): Saves a copy of the whole site, restores it or deletes it

### Updating a Site

**Check for updates** takes a site forward in two ways:

1. **Update to the latest point release** of its Moodle version, for example from 5.2.4 to 5.2.6.
2. **Upgrade to a newer version** of Moodle, for example from 5.2 to 5.3.

A site has to be on the latest point release of its version before it can move to a newer version. If it is behind, MoodleDocks offers only the update. When that is done, select **Check for updates** again to see the newer versions.

#### Before You Start

- Make sure Docker Desktop is running and you are connected to the internet.
- Check that you have enough free disk space for a copy of the site's data. The dialog shows the size.
- Check that your add-ons support the new release, especially before you upgrade to a newer version. MoodleDocks keeps your add-ons but does not update them.
- Start a new site at least once. MoodleDocks can only update a site that has finished installing.

#### Update to the Latest Point Release

1. Select **Check for updates** (↑) on the project card. The site can be running or stopped.
2. Read the result. If there is a newer release, the dialog shows it with the size of the snapshot.
3. Select **Update to 5.3.2** (the button shows the release you will get).
4. Wait while the project card shows the progress. The site is unavailable during this time. Keep MoodleDocks open until the update is finished.
5. When the status shows **Running**, select **Open Moodle**. The project card shows the new release. A site that was stopped is also running after the update.

#### Upgrade to a Newer Version

1. Select **Check for updates** (↑) on the project card. If there is a newer point release, install it first and then start again from this step.
2. Choose a version. The very next version is selected, and long-term support versions are marked **LTS**.
3. If the dialog lists add-ons, check that they support that version.
4. Select **Upgrade to 5.3.2** (the button shows the release you will get).
5. Wait until the status shows **Running**, as for an update. An upgrade takes longer, because MoodleDocks may also need to download newer versions of PHP and MySQL.

You can go one version at a time or skip versions:

| From    | To                               |
| ------- | -------------------------------- |
| **4.4** | 4.5 (LTS), 5.1, 5.2 or 5.3 (LTS) |
| **4.5** | 5.1, 5.2 or 5.3 (LTS)            |
| **5.0** | 5.1, 5.2 or 5.3 (LTS)            |
| **5.1** | 5.2 or 5.3 (LTS)                 |
| **5.2** | 5.3 (LTS)                        |

Skipping versions is safe: Moodle runs the upgrade steps of every version in between. A site can't go back to an older version after a successful upgrade.

**Chat and Survey activities**: Moodle 5.0 removed these two activities. When you upgrade a site from 4.4 or 4.5 to 5.1 or later, Moodle deletes all Chat and Survey activities in its courses, with their data. If you need them, keep the site on 4.5.

MoodleDocks also makes these changes to the site when the new version needs them:

- It sets the PHP and MySQL versions in `docker-compose.yml`. Your other changes to this file are kept.
- Moodle 5.1 and later serve the site from a folder named `public`. Coming from an older version, MoodleDocks changes `config/apache.conf` and moves your add-ons to the same place inside `public`, for example from `local/example` to `public/local/example`. Your own files next to `config.php` stay where they are.

#### What Happens During an Update or Upgrade

| Step on the card     | What MoodleDocks does                                                            |
| -------------------- | -------------------------------------------------------------------------------- |
| **Preparing update** | Checks the site's files and downloads the new release. The site stays available. |
| **Saving snapshot**  | Stops the site and saves a copy of its database, uploaded files and settings.    |
| **Updating code**    | Replaces the Moodle core files with the new release.                             |
| **Upgrading Moodle** | Runs Moodle's own upgrade and clears the caches.                                 |
| **Restoring site**   | Only if the update fails: puts the old release and the snapshot back.            |

Your courses, users, uploaded files, `config.php` and add-ons are kept, apart from activities that a newer version of Moodle no longer has (see above).

#### Sites Created with Older Versions of MoodleDocks

You can update and upgrade these sites like any other site. Start the site once in the new MoodleDocks first. If it is still running from before, stop it and start it again. The dialog tells you when one of these applies:

- **The site was installed from a ZIP file**: The first update or upgrade also switches its code to git. You don't need git on your computer, and your files stay as they are.
- **The site was created with MoodleDocks 1.2.6 or earlier**: An upgrade to a newer version also replaces its `docker-compose.yml` and adds a `config` folder with the settings for Apache, PHP and MySQL. The site keeps its ports, database password and data. Moodle may then show the notice "Router not configured". The router works; to remove the notice, add `$CFG->routerconfigured = true;` to the site's `config.php`, above the `require_once` line.

#### If an Update Does Not Finish

- **The update failed and the site was restored**: The site is back on its old release with all its data. Select **View Logs** to see the cause, which is often an add-on that does not support the new release.
- **The update was interrupted**: MoodleDocks or the computer was closed during the update. Select **Retry** to restore the site, then update again. If the site is only stopped and shows no error, the update had not changed it yet: start it and update again.
- **The site could not be restored**: Select **View Logs** to see the cause, for example a full disk. Solve the problem, then select **Retry**. The snapshot is kept.

#### If an Update Cannot Start

- **Moodle core files have been edited**: The dialog lists the files. Save a copy of any changes you want to keep, then put the original files back. Open a terminal in the project folder (the one with `docker-compose.yml`) and run this command, with the site's current release and the file's name:

  ```bash
  docker compose run --rm --no-deps --entrypoint git --workdir / moodle -C /var/www/html -c "safe.directory=*" restore --source=v5.3.1 --staged --worktree lib/example.php
  ```

- **The git repository has files that are not part of Moodle**: You added files, such as an add-on, to the site's git repository. An update would remove them. Open a terminal in the project folder and run this command, with the add-on's folder, to take it out of git. Its files stay in the site.

  ```bash
  docker compose run --rm --no-deps --entrypoint git --workdir / moodle -C /var/www/html -c "safe.directory=*" rm -r --cached public/local/example
  ```

  These commands run git inside the site's container. Git runs commands from a repository's settings, and an add-on can change those settings, so avoid running git on your own computer in the `moodlecode` folder.

- **Files are in the way of the new release**: The dialog lists the files. They have the same names as new files in Moodle, or they are in the folder of an activity or block that the new version no longer has. Move or delete them, then update again. Names that start with a dot, such as `.DS_Store`, are hidden files.
- **The site is on a weekly build**: MoodleDocks can only update sites on a point release. A weekly build has a plus sign in its release, such as 5.1.1+.
- **Start this site once, then update it**: The site has not finished installing, or it was not started yet in this version of MoodleDocks. Start it, wait until it is running, then try again. If it is running already, stop it first.
- **A folder is a link to another folder**: The snapshot can't include files outside the project folder. Move the files into the project folder, then try again.
- **`docker-compose.yml` has been edited**: This only matters for sites created with MoodleDocks 1.2.6 or earlier, when you upgrade them to a newer version. MoodleDocks replaces the file and doesn't want to lose your changes. Undo them, upgrade the site, then add them to the new file.
- **The site already has a file in `config`**: This also only matters for those older sites. MoodleDocks needs to create `apache.conf`, `php.ini` and `mysql.cnf` in the `config` folder. Move your own file somewhere else, then upgrade.
- **`docker-compose.yml` mounts a folder inside Moodle's code**: You added a volume, such as an add-on you are developing. MoodleDocks can't move it into `public`. Copy the folder into `moodlecode`, remove the volume from `docker-compose.yml`, then upgrade.
- **The site uses its own PHP or MySQL image**: MoodleDocks can only upgrade sites to a newer version when they use the images it set up in `docker-compose.yml`.
- **GitHub could not be reached**: Check your internet connection and try again.

### Snapshots

A snapshot is a copy of the whole site at one moment: the database, uploaded files, add-ons, `config.php`, the Docker settings and your changes to Moodle's own files. MoodleDocks saves one before every update or upgrade, and you can take one yourself at any time. This is useful for repeating a test on the same content, for example an upgrade from 4.5 to 5.1 and then, after a restore, from 4.5 to 5.3.

Each site has one snapshot, in the `.snapshot` folder inside the project folder. A new snapshot replaces it, and so does an update or upgrade. Deleting the project also deletes its snapshot, so keep your own backup of anything important. The folder `node_modules` next to `config.php` is not in a snapshot, and a restore doesn't change it.

#### Take a Snapshot

1. Select **Snapshot** (camera) on the project card. The site can be running or stopped.
2. Select **Take snapshot**. If the site has a snapshot already, confirm with **Replace snapshot**.
3. Wait while the project card shows **Saving snapshot**. The site is unavailable during this time, and then goes back to running or stopped.

#### Restore a Snapshot

1. Select **Snapshot** (camera) on the project card. The dialog shows the Moodle version and the date of the snapshot.
2. Select **Restore**, then **Restore site**. Everything that was added or changed since the snapshot will be lost.
3. Wait until the status shows **Running**. If the restore is interrupted, select **Retry** to finish it.

The snapshot is kept, so you can restore it again. You can also restore a site that shows an error, for example after an add-on broke it. A folder or file of your own that you mounted inside Moodle's code in `docker-compose.yml` is not in the snapshot, and a restore doesn't change it.

A snapshot saved before MoodleDocks had this feature has no add-ons in it. It can only undo a failed update, so take a new one.

#### Delete a Snapshot

To free up disk space, select **Snapshot** (camera), **Delete**, then **Delete snapshot**. The site itself doesn't change. While a site needs its snapshot to recover from an interrupted update or restore, you can't delete it.

### Project States

| State            | Description                             | Action   |
| ---------------- | --------------------------------------- | -------- |
| **Running**      | Fully operational                       | Use it!  |
| **Provisioning** | Downloading Moodle (first start only)   | Wait     |
| **Installing**   | Installing Moodle and the sample course | Wait     |
| **Starting**     | Containers booting up                   | Wait     |
| **Waiting**      | Waiting for the database and web server | Wait     |
| **Stopping**     | Containers shutting down                | Wait     |
| **Updating**     | Updating or upgrading Moodle            | Wait     |
| **Stopped**      | Containers halted                       | Start it |
| **Error**        | Something went wrong                    | Check it |

---

## 🐛 Troubleshooting

### Docker Not Running

**Error**: "Docker is not running"

**Solution**: Launch Docker Desktop and wait for it to fully start, then retry.

### Port Already in Use

**Error**: "Port 8080 is already in use"

**Solution**: Stop the conflicting service or choose a different port when creating a project.

### Project Stuck Installing

**Solution**:

- Check Docker Desktop has sufficient resources (4GB+ RAM)
- Check internet connection (Moodle downloads are 100-200MB+)
- View project logs for detailed error messages

### Computer Running Slowly

Each running project uses four containers (Moodle, cron, database and phpMyAdmin). Stop projects you aren't using, especially on machines with 16GB of RAM or less.

### macOS App Blocked

If macOS blocks the app:

1. Right-click the app → **Open**
2. Or go to **System Settings → Privacy & Security** → **Open Anyway**
3. After first launch, future launches will work normally

---

## 👥 Contributors

- **Khairu Aqsara** ([@khairu-aqsara](https://github.com/khairu-aqsara)) - Lead Developer
- **Thom Rawson** ([@tallthom](https://github.com/tallthom)) - Moodle Specialist & Core Contributor
