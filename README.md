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
3. CasaOS → **Custom Install** → **Import** → paste `docker-compose.yml`. Change the lines that have `CHANGE`.
4. Open `http://HOST-IP:3020`.

## Add an account

1. Select **Add account** and open the Microsoft sign-in page. Microsoft shows the app name **rclone**.
2. After the sign-in, the browser cannot open `localhost:53682`. This is correct.
3. Copy the full address of that page and paste it in the app.

If a sign-in expires, add the same account again. The app updates it.

## Settings

| Variable | Default | Function |
|---|---|---|
| `APP_PASSWORD` | – | Password for the app (required) |
| `PUID` / `PGID` | `1000` | User that writes the files |
| `RCLONE_ONEDRIVE_CLIENT_ID` / `RCLONE_ONEDRIVE_CLIENT_SECRET` | rclone's own | Your own Azure app (optional). Redirect URI: `http://localhost:53682/` |

`/config` contains the OneDrive tokens. Keep this folder private.

## Problems

- **The container does not start, "mount error":** the NAS address, share, username, or password is incorrect.
  Docker keeps the old share settings. After a change, delete the container and the `nas` volume
  (`docker volume ls`, `docker volume rm NAME`), then install again. This does not delete files on the NAS.
- **The NAS share is already mounted on the host:** replace `nas:/nas` with `/your/path:/nas` and delete the
  `volumes:` block at the end.
- **No install button on a phone or laptop:** browsers install apps only from HTTPS. Use a reverse proxy with HTTPS.
- **OneNote notebooks** do not show. OneDrive does not let apps download them as files.

## Development

`npm test` needs Node 22 and `rclone` in the PATH.
