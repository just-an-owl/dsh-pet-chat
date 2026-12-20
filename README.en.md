# Desktop Pet (`dsh-pet-chat`)

English | [Русский](README.md)

Desktop Pet is a Windows plugin for DeepSeek Harness Web. It shows a character in a transparent window above other apps without taking focus. The character appears when an agent finishes a turn, asks a question, requests approval, reports an error, or waits for your reply.

> [!IMPORTANT]
> **The overlay can use substantial memory even when the character is hidden.** Uploading and previewing images also uses memory in the host and browser.

## What affects memory use

The overlay runs in a separate Windows PowerShell process that uses WPF. By default, it starts with the plugin and keeps running when the character disappears.

The images you upload also affect memory use:

- **Resolution.** The overlay limits the size of decoded still images to fit the window at the current Windows display scaling. Large originals can still cause temporary memory spikes during decoding.
- **Animation.** The overlay holds GIF frames or the original sprite sheet in memory during playback. Larger frames and longer animations can increase memory use.
- **Gallery.** The settings panel loads original images for previews as you scroll. Several large images on screen can increase browser memory use.

### How to reduce memory use

1. Resize images before uploading them. For example, a 300 DIP window at 150% Windows display scaling needs about 450 pixels on the image’s longest side.
2. Use a still PNG if you don’t need animation. For GIFs, reduce the frame count and resolution where possible.
3. If you rarely need notifications, turn off **Start overlay in advance** and save your settings. The next time the plugin starts, it will wait until the first notification or test to launch the overlay. The first appearance may take longer. Changing this setting does not stop an overlay that is already running.

## Compatibility

Desktop Pet 0.1.0 was tested with **DeepSeek Harness 0.2.2-rc.5** using the web interface on Windows. Compatibility with other versions of DeepSeek Harness has not been verified.

## Installation and first run

You need an interactive Windows desktop, Windows PowerShell with WPF support, DeepSeek Harness Web, and Node.js 24.9.0 or later. The overlay cannot start if your system policy blocks PowerShell scripts.

1. In DeepSeek Harness Web, open **Plugins → Add plugin** and select the `dsh-pet-chat` directory containing `package.json`.
2. Open **Settings → Desktop Pet**. Under **General**, choose the monitor, corner, and character size, then click **Save**.
3. Under **Diagnostics**, click **Show test**. You can try the plugin without uploading any images. It uses a built-in placeholder for events without a picture binding.

## Custom images

Under **Pictures**, click **Upload pictures** and select up to 50 files at a time. Files are sent one at a time. If one file is rejected, the rest will still be processed. Keep the panel open until the upload finishes.

Expand the summary to see the result for each file. **Unconfirmed** means the outcome is unknown, for example because the connection dropped before the response arrived. You can select the same files again: identical content is stored only once, even under different filenames.

Open **Picture bindings**, choose an event, and select the images to use. If you select more than one, choose **Cycle** to show them in order or **Random** to pick one at random. Choose an animation type and save your settings.

| Property | Limit |
| --- | --- |
| Formats | PNG, JPEG, GIF. APNG and WebP are not supported. |
| File size | Up to 10 MiB per file |
| Resolution | Up to 4096×4096 pixels |
| GIF | Up to 300 frames; width × height × frame count must not exceed 64 million pixels |
| Sprite sheet | One horizontal row of frames, 1–60 frames per second |

## Notification behavior

- By default, the character stays hidden when the relevant session is visible in a focused DSH tab.
- Questions and approval requests do not time out. You can temporarily hide or manually dismiss a notification under **Diagnostics**.
- By default, clicks pass through the overlay. Enable **Click on the silhouette** to open DSH by clicking the character. To open a specific session, set **URL template with `{sessionId}`**.

See the [plugin guide](docs/DETAIL.md) for details on restoring notifications after a restart, configuring links, and compatibility.

## License

Desktop Pet is distributed under the [MIT License](LICENSE).
