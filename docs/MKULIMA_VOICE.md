# Mkulima voice input (xAI STT)

- `POST /api/v1/ai/voice` (JWT; 6 requests/min; multipart field `audio`; max 2 MB and 60 s; optional `language` hint). Returns `{transcript, language, language_source, duration}`.
- Uses only xAI STT (`/v1/stt`, `grok-voice-transcribe-2.0`) via `AI_API_KEY`/`AI_BASE_URL`. Audio is held in memory, never written to disk or the DB, and zero-filled after use.
- Enabled only when `AI_ASSISTANT_ENABLED=true`, `AI_API_KEY` is set and `AI_VOICE_ENABLED` is not `false`.
- Nothing is sent automatically: the app shows the transcript in an editable box and only sends it to `/ai/chat` when the user taps Send. The `language` value is passed to chat so Mkulima replies in Swahili/Sheng.
- PINs are never accepted by voice or chat. Payments and bookings still require the in-app PIN prompt, and the tools and caps are unchanged.
- Swahili: xAI STT does not list Swahili as supported and labels Swahili audio `en`, so a word-list heuristic relabels it `sw` (`language_source: heuristic`). In tests (TTS-synthesised clips, not human speech) most words were correct, with word-split and spelling errors ("Nita futi" for "Nitafutie", "Bay Nafu" for "bei nafuu"). Sheng was understandable but rougher. This needs testing with real speakers.


## Call Mkulima (two-way voice call)

The app's **Call Mkulima** button replaces the old "Hey Mkulima" hands-free switch. It opens a full-screen call:
the app listens, detects when you stop talking, sends the clip, shows live captions, speaks the reply and listens again.
Talking over Mkulima stops its voice (barge-in).

- `MKULIMA_CALL_ENABLED=true` (default off) turns on:
  - `POST /api/v1/ai/call/turn` (multipart `audio`, optional `conversation_id`, `language`): xAI STT then Mkulima chat in
    call mode, in one trip. Throttled 30/min. A transcript that looks like a spoken PIN is refused (422) before Mkulima sees it.
  - `POST /api/v1/ai/call/speak` (`text`, optional `language`): MP3 of the reply from xAI TTS (`POST {AI_BASE_URL}/tts`),
    voice `MKULIMA_CALL_VOICE` (default `eve`), English pinned, every other language `auto`. Throttled 40/min. Not stored.
  - `GET /api/v1/ai/status` reports `voice_enabled` and `call_enabled`.
- `POST /api/v1/ai/chat` accepts `mode: "call"` for short, spoken, markdown-free replies.
- Payments and bookings during a call are only ever pending actions. The user confirms each on screen with PIN or biometrics.
- With the flag off, the app falls back to `/ai/voice` + `/ai/chat` and the phone's text-to-speech.
