import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const SOUND_SECONDS = 0.6;

const audio = {
  currentTime: 0,
  started: 0,
  tones: [] as Array<{ frequency: number; start: number; stop: number; peak: number }>,
};

function fakeParam(onSet: (value: number) => void) {
  return {
    setValueAtTime: (value: number) => onSet(value),
    linearRampToValueAtTime: (value: number) => onSet(value),
  };
}

class FakeAudioContext {
  state = "running";
  destination = {};
  get currentTime() {
    return audio.currentTime;
  }
  resume() {
    return Promise.resolve();
  }
  decodeAudioData() {
    return Promise.resolve({ duration: SOUND_SECONDS });
  }
  createOscillator() {
    const tone = { frequency: 0, start: 0, stop: 0, peak: 0 };
    audio.tones.push(tone);
    return {
      type: "",
      frequency: fakeParam((value) => {
        tone.frequency = value;
      }),
      connect() {},
      start(at: number) {
        tone.start = at;
      },
      stop(at: number) {
        tone.stop = at;
      },
    };
  }
  createGain() {
    const tone = audio.tones.at(-1)!;
    return {
      gain: fakeParam((value) => {
        tone.peak = Math.max(tone.peak, value);
      }),
      connect() {},
    };
  }
  createBufferSource() {
    return {
      buffer: null,
      connect() {},
      start() {
        audio.started += 1;
      },
    };
  }
}

async function loadUnlocked() {
  const notifications = await import("./threadNotifications");
  notifications.unlockNotificationAudio();
  return notifications;
}

beforeEach(() => {
  vi.resetModules();
  audio.currentTime = 0;
  audio.started = 0;
  audio.tones = [];
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ arrayBuffer: async () => new ArrayBuffer(0) })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("playNotificationSound", () => {
  it("preloads both sounds on unlock and reuses them for playback", async () => {
    const { unlockNotificationAudio, playNotificationSound } = await loadUnlocked();
    expect(fetch).toHaveBeenCalledTimes(2);
    unlockNotificationAudio();
    await playNotificationSound("completion", () => true);
    await playNotificationSound("input", () => true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(audio.started).toBe(2);
  });

  it("retries failed preloads on an alert rather than every gesture", async () => {
    vi.mocked(fetch).mockRejectedValue(new Error("offline"));
    const { unlockNotificationAudio, playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => true);
    expect(fetch).toHaveBeenCalledTimes(2);

    unlockNotificationAudio();
    expect(fetch).toHaveBeenCalledTimes(2);

    vi.mocked(fetch).mockResolvedValue(new Response(new ArrayBuffer(0)));
    await playNotificationSound("completion", () => true);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(audio.started).toBe(1);
  });

  it("plays one sound for threads that complete together", async () => {
    const { playNotificationSound } = await loadUnlocked();

    await Promise.all(
      Array.from({ length: 4 }, () => playNotificationSound("completion", () => true)),
    );

    expect(audio.started).toBe(1);
  });

  it("still plays an input alert over a completion sound", async () => {
    const { playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => true);

    await playNotificationSound("input", () => true);

    expect(audio.started).toBe(2);
  });

  it("leaves the slot free when a sound is turned off before it plays", async () => {
    const { playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => false);

    await playNotificationSound("completion", () => true);

    expect(audio.started).toBe(1);
  });

  it("plays Chief's chime as two quiet rising tones under 400 ms, in its own slot", async () => {
    const { playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => true);
    await playNotificationSound("chief", () => true);
    await playNotificationSound("chief", () => true);

    expect(audio.started).toBe(1);
    expect(audio.tones).toHaveLength(2);
    const [first, second] = audio.tones;
    expect(second!.frequency / first!.frequency).toBeGreaterThanOrEqual(1.25);
    expect(second!.frequency / first!.frequency).toBeLessThanOrEqual(1.34);
    expect(second!.start).toBeGreaterThan(first!.start);
    expect(Math.max(first!.stop, second!.stop) - first!.start).toBeLessThan(0.4);
    expect(Math.max(first!.peak, second!.peak)).toBeLessThanOrEqual(0.1);

    // Once the chime ends, the slot frees for the next one.
    audio.currentTime = 1;
    await playNotificationSound("chief", () => true);
    expect(audio.tones).toHaveLength(4);
  });
});
