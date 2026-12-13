MY MUSIC - desktop app
======================
IMPORTANT: do NOT double-click index.html (that opens it in a browser).
Install Node.js, then double-click  "Start My Music.bat"  to run the real app,
and  "Build EXE.bat"  to make the .exe.

1) Install Node.js (LTS) from nodejs.org
2) Open a terminal in this folder and run:   npm install
3) Test the app:                            npm start
4) Build the Windows exe:                   npm run dist          (single portable .exe, in the "dist" folder)
   or an installer:                         npm run dist:setup

First launch: click "Choose" in the sidebar (bottom left) and pick your music folder.
Lyrics: put song.lrc (synced) or song.txt (plain) next to song.mp3 - same file name.
Covers: embedded MP3 cover art, or cover.jpg / folder.jpg in the song's folder.
Island: drag it anywhere, drop near the top-middle and it snaps back and docks. Double-click it to reset.
Closing the window hides the app to the tray (music + island keep going). Quit from the tray menu.
Shortcuts: Space play/pause, N/P next/previous, L like, S shuffle, M mute, F full screen, W island, Y lyrics.

Covers: put an image with the SAME name as the song (song.jpg / .png / .webp) in the song's folder.

Island lyrics: hover the island and press the speech-bubble button - the island then shows the live lyric line while a song with a .lrc file plays.
Resume: the app remembers your last song, position, shuffle and repeat.
Start with Windows: tray icon > "Start with Windows" (works in the built exe, not in npm start). It starts hidden: island + tray only.

Full screen (click the cover in the bottom bar, or press F): a bass ring pulses around the cover and the waveform is clickable to seek.
Island: scroll the mouse wheel over it to change the volume.
8D spin: the "EQ" menu in the toolbar has "8D spin (earbuds)" - the sound slowly circles your head. Use earbuds.
Your stats: sidebar > "Your stats".

Quick search: press Ctrl+K anywhere - type a song/artist or a command (shuffle everything, lyrics, stats, island...), arrows + Enter.
Island notifications: liked a song, new songs found, shuffle, playlists... every little message also pops out of the island.
EQ menu: "Concert hall" adds reverb; "8D spin" now has a bit of hall too.
Taskbar: the app icon shows the song progress, and hovering it shows prev / play-pause / next buttons. The tray icon tooltip shows the current song.

STARTUP (important)
- Use the INSTALLER build for this:  npm run dist:setup   (the portable exe works too, but must stay in the same folder).
- First time you open the built app it asks: "Show the Dynamic Island when Windows starts?"  Say yes.
- You can change it any time: sidebar (bottom left) > STARTUP > "Start with Windows" and "Ask me at startup / Island only / Open the full app".
- When Windows starts, only the island appears at the top with "Start My Music?  [Start] [No thanks]".
    Start -> the island is ready (full app stays hidden, press play on the island).
    No thanks -> the app closes.   No answer for 30 s -> the island tucks away, tray icon stays.
- Also in Windows: Settings > Apps > Startup must have "My Music" switched on.

ISLAND: click the island itself to open the BIG card (cover, seek bar, controls). Move the mouse away and it shrinks.
Global keys: Ctrl+Alt+Space play/pause, Ctrl+Alt+Right/Left next/previous, Ctrl+Alt+I show/hide island.
Smooth transitions: songs fade out at the end and fade in at the start (turn off with Ctrl+K > "Smooth song transitions").

AUTO LYRICS + COVERS (needs internet)
- Ctrl+K > "Download missing lyrics and covers": finds synced lyrics (lrclib.net) and covers (Apple iTunes search) for every song that lacks them,
  and saves them NEXT TO the songs (song.lrc / song.jpg), so they stay forever. Run the command again to stop it.
- One song: its "..." menu > "Find lyrics and cover online", or the "Find lyrics online" button on the lyrics screen.
- Only the artist and song title are sent to those services.

KARAOKE: EQ menu > "Karaoke (reduce vocals)" (or Ctrl+K > "Karaoke mode") - turns vocals down and opens the lyrics.
  Works best on stereo songs; it also lowers some bass because it removes whatever sits in the center of the mix.
LYRICS OFFSET: on the lyrics screen use "Earlier" / "Later" if a song's lyrics are out of sync (remembered per song).
VISUALIZERS: in full screen press V (or click the cover) to switch Ring / Equalizer / Scope.

ONLINE FINDER (many free sources, each one tried until something is found)
- Sidebar (bottom left): "Find lyrics, covers & details"   - or Ctrl+K and type "download".
- Lyrics:  LRCLIB (exact, then search) > NetEase (timed lyrics, good for Asian songs) > lyrics.ovh > ChartLyrics.  Timed lyrics are preferred over plain text.
- Covers:  iTunes > Deezer > MusicBrainz/Cover Art Archive > TheAudioDB > iTunes albums.  Songs of one album share the cover so it is only downloaded once.
- Details: songs showing "Unknown artist" get their artist/album filled in from the same lookups when the title matches clearly.
- Everything is saved next to your songs (song.lrc, song.jpg), so it works offline afterwards. Click the button again to stop.

NEW VIEWS: sidebar > Albums and Artists (grids of covers, click one to open it).
ENDLESS AUTOPLAY: Ctrl+K > "Endless autoplay" - when your queue ends it keeps going with songs from the same artist/album, then the rest.

SETTINGS (new): sidebar > Settings (bottom left), or Ctrl+, , or tray icon > Settings.
 - Music library: folder, rescan, find lyrics/covers/details
 - Startup: start with Windows + what you see at startup
 - Appearance: app color and Dynamic Island color (8 deep earthy palettes: Burgundy, Terracotta, Ochre, Moss, Forest, Chestnut, Plum, Slate indigo)
 - Dynamic Island: show/hide, live lyrics, app messages, reset position
 - Playback: smooth transitions, endless autoplay
 - Sound: equalizer and effects (moved here from the home page)
 - Full screen: visualizer Ring / Scope / Off
The island's glow now stays inside the island. Full screen: the cover turns once, gently, when the song changes, and the progress line is a slim draggable line.

HOME (new first page): greeting, "pick up where you left off", quick tiles, Daily Mix 1-3 (made from what you play and like, new every day),
  Recently added, Jump back in, Your top artists, Forgotten gems.
BACKUP: Settings > Your data > Back up / Restore (likes, playlists, stats, settings in one file).
ISLAND: swipe sideways with two fingers on the touchpad over the island = next / previous. Scroll up/down = volume.
COVERS: big covers are quietly shrunk to 800px copies in the background (stored in the app's data folder) so changing songs stays smooth.

SIDEBAR: rebuilt so nothing gets squashed on short windows. The top part scrolls by itself; Playlists, "+ New playlist" and Settings stay fully visible.
SEARCH INSIDE LYRICS: Ctrl+K and type a line you remember (3+ letters). Songs whose lyrics contain it appear with the line shown; Enter plays the song
  and jumps to that exact moment (timed lyrics) and opens the lyrics. The first search reads your lyric files once, then it is instant.
ADAPTIVE COLORS: Settings > Appearance > "Adapt colors to the album cover" - the whole app color morphs smoothly to each cover (deep tones). Grey covers keep your chosen color.
STATS IMAGE: Your stats > "Save as image" saves a shareable picture of your top songs and artists.

TIMED LYRICS ONLY
- The online finder now saves ONLY lyrics with timestamps (they follow the music). Plain lyrics are never downloaded.
- Sources with timing: LRCLIB (3 different searches), NetEase, Kugou.
- "Find synced lyrics, covers & details" also re-checks songs that only have plain text lyrics (badge "TEXT") and replaces them with a timed .lrc when one exists.
- Ctrl+K lyric search only looks inside timed lyrics, because only those can jump to the exact moment.
- On the lyrics screen, plain lyrics show a note and a "Find timed version online" button.

KARAOKE FILL: the current lyric line fills up as it is sung - on the lyrics screen, under the title in full screen, and in the island. Settings > Full screen > "Karaoke fill in lyrics".
QUEUE: button next to the lyrics button, or press Q. Drag songs to reorder, x to remove, click to jump. Song menu > "Add to queue".

ISLAND LOOK: dark liquid glass notch. Flush with the top edge, square top corners, smooth rounded bottom corners, same width and position as before.
Smoked translucent glass, soft top gloss, a pale reflection pooling at the bottom edge, silver rim light, inner shading, and two slow water-like light bands drifting across.
Nothing glows outside the island. (Windows cannot blur the desktop behind a shaped transparent window, so the glass is built from translucency and reflections.)

ISLAND SHAPE: hangs from the top edge like the macOS notch - the top corners flare outward in a smooth concave curve and melt into the screen edge. When you drag it away the flares fold in and it becomes a rounded pill; drop it back near the top-middle and they grow again.

PERFORMANCE (nothing removed, only things that ran for no reason were stopped)
- The island no longer redraws 60 times a second forever; it only draws while music plays or the bars are still settling.
- The water light on the island drifts at ~12 fps and only while music plays (it used to animate nonstop at full speed). The unused blur filter was removed.
- The island feed uses ~25 updates/s while playing and 2/s when paused (was a fixed 30/s). Mouse tracking is throttled.
- The reverb engine now only runs when "Concert hall" or "8D spin" is selected (it used to convolve audio all the time).
- The spectrum drawing sleeps when music is paused or the window is hidden; lyrics screen runs at 30 fps; animations pause while the window is hidden.
- The taskbar progress/tooltip are only updated when they actually change.

ISLAND STYLES (Settings > Dynamic Island > Island style)
 1. Solid black  - pure black macOS notch, hanging from the top edge with smooth curved flares.
 2. Dark glass   - the smoked liquid-glass look.
 3. Water glass  - light aqua glass, no dark: frosted blur of whatever is behind the island, bubbles rising, caustic light bands.
    (To blur the real desktop the island is hidden from screen capture while this style is on, so screenshots/recordings will not show it. Switch style to take a screenshot.)
The notch is now ONE shape (flared top corners + rounded bottom), not an island plus separate pieces, so there is no seam.
At rest the island shows only the cover and the equalizer. Move the pointer over it to get previous / play-pause / next / lyrics.
CPU: the island no longer pulses the cover, no longer fills the lyric text per frame, draws its bars at 30 fps, the app feeds it ~16 updates/s, and lyric lines on the lyrics screen no longer use a blur filter.

LOCK SCREEN / AIRPODS / SLEEP
- Windows media controls are back: the lock screen, the volume flyout and your AirPods (single press = play/pause, double = next, triple = previous) control the app, and the lock screen shows the cover, title, artist and progress.
- Keyboard media keys still work through a backup hotkey. If a key and Windows both report the same press, the app acts once.

ISLAND
- The shape is now drawn as one smooth outline that is recomputed while it morphs (no seams, no thin line when it shrinks, and it turns round instantly when you start dragging it).
- Water style = ONE transparent, blurred bubble: same shape, a soft highlight on the surface, a thin pale rim, and one calm highlight gliding across it only while music plays.
- Click the island to open the big card, then press the queue button: see the next songs, tap one to play it now, ^ to play it next, x to remove it. (Needs a queue: play a song from a list.)

THIS UPDATE
- Island: the outline is now set straight on the element every frame and re-checked after every change (the odd shape after dragging came from a stale outline).
  It reopens by itself if it ever closes unexpectedly, and the page header text can no longer show. Water style no longer grabs the screen every few seconds
  (that was the likely cause of the cursor stutter): it takes one picture when you pick it, move the island, or touch it (at most every 30 s).
- Full screen: new cover motion (old cover leaves upward, new one rises from the bottom), smaller layout, queue button (cover slides left, list slides in),
  volume and sleep timer, and the screen stays awake while it is open.
- Lyrics editor: song menu > "Edit lyrics", or the buttons on the lyrics screen. Write the text, or press "Time it" and tap Enter at every line while the song plays.
- Duplicate songs: exact same file twice -> the extra copy goes to the Recycle Bin (Settings > Music library to switch it off).
- Output device: speaker button in the player bar, or Settings > Sound.
- Playlists: open one and use "Add songs" / "Add folder". Several music folders: Settings > Music library > "Add another folder".
- Import a playlist from a list: Settings > Music library > Import (m3u/m3u8/txt/csv).
- Lock screen / AirPods: Settings > Playback > "Lock screen and headphone controls". Use the INSTALLER build (npm run dist:setup) so Windows knows the app.
