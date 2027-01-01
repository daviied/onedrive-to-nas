# OneDrive to NAS

Web app to pull files and folders from one or more personal OneDrive accounts to a NAS.
It uses [rclone](https://rclone.org) for the transfers.

- Many accounts. Different accounts pull at the same time.
- Read-only access to OneDrive. The app does not delete files on the NAS.
- Files go from OneDrive through the Docker host to the NAS, not through your browser.
- A pull continues after a container restart. Complete files are not downloaded again.

## Install

1. Push to `main`. GitHub Actions builds `ghcr.io/daviied/onedrive-to-nas:latest`.
2. Make the image public: GitHub profile → **Packages** → `onedrive-to-nas` → **Package settings** →
   **Change visibility**. The image contains no passwords or tokens. To keep it private, run
   `docker login ghcr.io` on the host with a token that has `read:packages`.
3. CasaOS → **Custom Install** → **Import** → paste `docker-compose.yml`. No changes are necessary.
4. Open `http://HOST-IP:3020` immediately and set the app password. The first person who opens the app sets it.
5. Select **Connect NAS**. Type the NAS address, share, user name, and password (SMB).

## Add an account

1. Select **Add account** and open the Microsoft sign-in page. Microsoft shows the app name **rclone**.
2. After the sign-in, the browser cannot open `localhost:53682`. This is correct.
3. Copy the full address of that page and paste it in the app.

If a sign-in expires, add the same account again. The app updates it.

## Settings

| Variable | Default | Function |
|---|---|---|
| `APP_PASSWORD` | – | Optional. Replaces the password that you set in the app |
| `PUID` / `PGID` | `1000` | User that writes the files |
| `RCLONE_ONEDRIVE_CLIENT_ID` / `RCLONE_ONEDRIVE_CLIENT_SECRET` | rclone's own | Your own Azure app (optional). Redirect URI: `http://localhost:53682/` |

`/config` contains the OneDrive tokens and the NAS login. Keep this folder private.

## Problems

- **Forgotten app password:** delete `/DATA/AppData/onedrive-to-nas/auth.json` and restart the container.
- **The app does not find the NAS:** use the IP address. Names such as `nas.local` usually do not work in Docker.
- **The NAS share is already mounted on the host:** add the volume `/your/path:/nas` and do not connect a NAS in the app.
- **No install button on a phone or laptop:** browsers install apps only from HTTPS. Use a reverse proxy with HTTPS.
- **OneNote notebooks** do not show. OneDrive does not let apps download them as files.

## Development

`npm test` needs Node 22 and `rclone` in the PATH. The SMB test also needs root and `smbd` (samba); without `smbd`, the test is skipped.
