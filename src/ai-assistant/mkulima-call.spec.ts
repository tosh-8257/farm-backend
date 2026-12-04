import { ServiceUnavailableException } from '@nestjs/common';
import { AiAssistantController } from './ai-assistant.controller';
import {
  CALL_INSTRUCTION,
  looksLikeSpokenPin,
  spokenText,
  TTS_MAX_CHARS,
  ttsLanguage,
  VoiceService,
} from './voice.service';

const cfg = (env: Record<string, string>) =>
  ({ get: (k: string) => env[k] }) as any;
const ON = { AI_ASSISTANT_ENABLED: 'true', AI_API_KEY: 'k-test' };
const CALL = { ...ON, MKULIMA_CALL_ENABLED: 'true' };
const audio = () =>
  ({
    buffer: Buffer.alloc(800, 1),
    mimetype: 'audio/mp4',
    size: 800,
  }) as any;

afterEach(() => jest.restoreAllMocks());

describe('Call Mkulima voice', () => {
  it('is off unless MKULIMA_CALL_ENABLED=true and voice is on', () => {
    expect(new VoiceService(cfg(ON)).callEnabled()).toBe(false);
    expect(new VoiceService(cfg(CALL)).callEnabled()).toBe(true);
    expect(
      new VoiceService(
        cfg({ ...CALL, AI_VOICE_ENABLED: 'false' }),
      ).callEnabled(),
    ).toBe(false);
    expect(
      new VoiceService(cfg({ MKULIMA_CALL_ENABLED: 'true' })).callEnabled(),
    ).toBe(false);
  });

  it('refuses to speak when calls are off, without calling xAI', async () => {
    const f = jest.spyOn(global, 'fetch' as any);
    await expect(new VoiceService(cfg(ON)).speak('Hi')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(f).not.toHaveBeenCalled();
  });

  it('calls xAI /tts with clean text, auto language for Swahili, and returns MP3 bytes', async () => {
    const f = jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: true,
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    } as any);
    const out = await new VoiceService(cfg(CALL)).speak(
      '**Salio lako** ni KSh 500',
      'sw',
    );
    expect([...out]).toEqual([1, 2, 3]);
    const [url, init] = f.mock.calls[0] as any[];
    expect(url).toBe('https://api.x.ai/v1/tts');
    expect(init.headers.authorization).toBe('Bearer k-test');
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({
      text: 'Salio lako ni KSh 500',
      voice_id: 'eve',
      language: 'auto',
    });
  });

  it('uses MKULIMA_CALL_VOICE and maps provider failures to plain errors', async () => {
    jest
      .spyOn(global, 'fetch' as any)
      .mockResolvedValue({ ok: false, status: 429 } as any);
    await expect(
      new VoiceService(cfg({ ...CALL, MKULIMA_CALL_VOICE: 'ara' })).speak(
        'Hello',
        'en',
      ),
    ).rejects.toMatchObject({ status: 429 });
    const body = JSON.parse((global.fetch as any).mock.calls[0][1].body);
    expect(body.voice_id).toBe('ara');
    expect(body.language).toBe('en');
  });

  it('cleans markdown and caps spoken length', () => {
    expect(spokenText('# Hi\n- **one**\n- [two](http://x)')).toBe('Hi one two');
    expect(spokenText('a'.repeat(5000)).length).toBe(TTS_MAX_CHARS);
    expect(ttsLanguage('en-KE')).toBe('en');
    expect(ttsLanguage('ki')).toBe('auto');
    expect(ttsLanguage(null)).toBe('auto');
  });

  it('spots a spoken PIN in English or Swahili', () => {
    expect(looksLikeSpokenPin('my pin is 1234 send 500')).toBe(true);
    expect(looksLikeSpokenPin('nambari ya siri 4321')).toBe(true);
    expect(looksLikeSpokenPin('send 1500 to 0712345678')).toBe(false);
  });
});

describe('POST /ai/call/turn', () => {
  const make = (env: Record<string, string>) => {
    const voice = new VoiceService(cfg(env));
    const svc = { chat: jest.fn(), status: jest.fn() } as any;
    const billing = {
      assertCanUse: jest.fn().mockResolvedValue(undefined),
      charge: jest.fn().mockResolvedValue(undefined),
    } as any;
    return {
      ctl: new AiAssistantController(svc, voice, billing),
      voice,
      svc,
      billing,
    };
  };

  it('is blocked when the flag is off', async () => {
    const { ctl, svc } = make(ON);
    await expect(
      ctl.callTurn({ id: 'u1' }, audio(), {}),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(svc.chat).not.toHaveBeenCalled();
  });

  it('transcribes, bills the audio, and asks Mkulima in call mode', async () => {
    const { ctl, voice, svc, billing } = make(CALL);
    jest.spyOn(voice, 'transcribe').mockResolvedValue({
      transcript: 'nitumie salio yangu sasa',
      language: 'sw',
      language_source: 'stt',
      duration: 3,
    });
    svc.chat.mockResolvedValue({
      conversation_id: 'c1',
      message: { content: 'Salio lako ni KSh 500.' },
      pending_actions: [],
    });
    const r = await ctl.callTurn({ id: 'u1' }, audio(), {
      conversation_id: 'c1',
    });
    expect(billing.charge).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'voice', audioSeconds: 3 }),
    );
    expect(svc.chat).toHaveBeenCalledWith(
      'u1',
      'nitumie salio yangu sasa',
      'c1',
      'sw',
      { voiceCall: true },
    );
    expect(r).toMatchObject({
      transcript: 'nitumie salio yangu sasa',
      conversation_id: 'c1',
    });
  });

  it('returns no reply for silence and refuses a spoken PIN', async () => {
    const { ctl, voice, svc } = make(CALL);
    const t = jest.spyOn(voice, 'transcribe');
    t.mockResolvedValueOnce({
      transcript: '',
      language: null,
      language_source: 'stt',
      duration: 1,
    });
    const quiet = await ctl.callTurn({ id: 'u1' }, audio(), {});
    expect(quiet.message).toBeNull();
    t.mockResolvedValueOnce({
      transcript: 'send 500 my pin is 1234',
      language: 'en',
      language_source: 'stt',
      duration: 2,
    });
    await expect(ctl.callTurn({ id: 'u1' }, audio(), {})).rejects.toThrow(
      'do not say your PIN',
    );
    expect(svc.chat).not.toHaveBeenCalled();
  });

  it('reports call_enabled in status and keeps the call instruction PIN-safe', () => {
    const { ctl, svc } = make(CALL);
    svc.status.mockReturnValue({ enabled: true, actions: [] });
    expect(ctl.status()).toMatchObject({
      enabled: true,
      voice_enabled: true,
      call_enabled: true,
    });
    expect(CALL_INSTRUCTION).toMatch(/PIN or fingerprint/);
    expect(CALL_INSTRUCTION).toMatch(/never say it was sent/);
  });
});
