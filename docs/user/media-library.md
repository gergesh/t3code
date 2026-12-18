# Media library and review player

Agents that render video, images or audio into your project (a code-to-video framework, a screenshot script, anything that writes files) need no integration: T3 Code lists those files, plays them, and lets you leave comments that go back to the agent.

## Browse renders

Open **Media & links** from the right panel's **+** menu and pick **Library**. It lists video, image and audio files from `out/`, `renders/` and `output/` in the thread's folder, newest first, and updates as files appear. Set `mediaFolders` in [`t3.json`](./t3-json.md) to scan other folders.

- Renders of one thing are grouped as versions: `promo-001.mp4`, `promo_v2.mp4` or `renders/run-3/promo.mp4` all count as `promo`.
- Posters need `ffmpeg`, and exact frame rates need `ffprobe`. Without them the library still works, with an icon instead of a poster.
- Hidden folders, `node_modules` and links that leave the project are skipped, and a library holds up to 1,000 files.
- **In this thread** lists the media and links shared in the thread's messages instead.

## Review a render

Open a render to watch it in the review player. Space plays, `,` and `.` step a frame (hold Shift for ten), `J` `K` `L` shuttle, `I` and `O` set a loop, `C` comments and `F` goes full screen. **Compare** plays two versions side by side or with a wipe. **Download** saves the file.

## Comment on a moment

Pause on a frame and press `C` to leave a note on that time, on the loop you set, or on a region you draw. Comments are stored with the project and the file's path, so they stay with a render when the agent writes it again; a comment made on an earlier render is marked as such. **Add to thread message** puts the comment into the thread's composer with its file and timecodes, so the agent receives it with your next message.
