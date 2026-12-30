export default class OutputDeviceManager {
  constructor({audioContext, mediaDevices = navigator.mediaDevices}) {
    this.audioContext = audioContext;
    this.mediaDevices = mediaDevices;
    this.selectedDeviceId = '';
    this.preferredDeviceId = '';
    // Some browsers return only the default output (or omit labels) until an
    // explicit selectAudioOutput() permission gesture has completed. Keep
    // authorized devices so a subsequent refresh cannot make the selection
    // disappear merely because enumerateDevices() returned a reduced list.
    this.authorizedOutputs = new Map();
    this._selection = Promise.resolve();
    this._switches = 0;
  }

  /**
   * True while the output is being changed. setSinkId() briefly suspends a
   * running context, which must not be mistaken for an audio failure.
   */
  get switching() { return this._switches > 0; }

  get supported() { return typeof this.audioContext.setSinkId === 'function'; }
  get authorizationSupported() { return typeof this.mediaDevices?.selectAudioOutput === 'function'; }

  async enumerateOutputs({includeAuthorized = true} = {}) {
    const devices = await this.mediaDevices?.enumerateDevices?.() || [];
    for (const device of devices) {
      if (device.kind === 'audiooutput' && device.deviceId) this.authorizedOutputs.set(device.deviceId, device);
    }
    const outputs = devices.filter((device) => device.kind === 'audiooutput' && device.deviceId);
    if (!includeAuthorized) {
      this.authorizedOutputs.clear();
      return outputs;
    }
    const byId = new Map(outputs.map((device) => [device.deviceId, device]));
    for (const [id, device] of this.authorizedOutputs) if (!byId.has(id)) byId.set(id, device);
    return [...byId.values()];
  }

  async select(deviceId = '') {
    if (!this.supported) {
      this.selectedDeviceId = '';
      return false;
    }
    const operation = this._selection.catch(() => {}).then(async () => {
      const wasRunning = this.audioContext.state === 'running';
      this._switches += 1;
      try {
        await this.audioContext.setSinkId(deviceId);
        if (wasRunning) await this._waitUntilRunning();
        this.selectedDeviceId = deviceId;
        return true;
      } finally { this._switches -= 1; }
    });
    this._selection = operation;
    return operation;
  }

  /** The browser restarts the context by itself after a switch; fail if it does not. */
  _waitUntilRunning(timeoutMs = 2000) {
    const context = this.audioContext;
    if (context.state === 'running') return Promise.resolve();
    return new Promise((resolve, reject) => {
      const finish = (settle, value) => {
        clearTimeout(timer);
        context.removeEventListener('statechange', check);
        settle(value);
      };
      const check = () => { if (context.state === 'running') finish(resolve); };
      const timer = setTimeout(() => finish(reject, new Error('Audio did not restart on this output.')), timeoutMs);
      context.addEventListener('statechange', check);
    });
  }

  async recover() {
    if (this.audioContext.state === 'closed') throw new Error('The browser closed the audio engine. Reload the page to restart audio.');
    if (this.supported) await this.select('');
    if (this.audioContext.state !== 'running') await this.audioContext.resume();
    if (this.audioContext.state !== 'running') throw new Error('Audio is interrupted. Reconnect an output and click Recover audio.');
  }

  async authorize() {
    if (!this.authorizationSupported) return null;
    const device = await this.mediaDevices.selectAudioOutput();
    if (device?.deviceId) {
      this.authorizedOutputs.set(device.deviceId, device);
      await this.select(device.deviceId);
    }
    return device || null;
  }

  /**
   * Remember the output saved by the user. It may not be listed yet: browsers
   * hide output devices until microphone access is granted.
   */
  setPreferred(deviceId = '') { this.preferredDeviceId = deviceId; }

  /** Select the saved output once, as soon as the browser lists it. */
  async restorePreferred(outputs) {
    const deviceId = this.preferredDeviceId;
    if (!deviceId || !outputs.some((device) => device.deviceId === deviceId)) return false;
    this.preferredDeviceId = '';
    const wasRunning = this.audioContext.state === 'running';
    try { return await this.select(deviceId); }
    catch {
      // Never resume a context the user has not started yet: it would wait for a click forever.
      await (wasRunning ? this.recover() : this.select(''));
      return false;
    }
  }

  async refresh(options = {}) {
    const outputs = await this.enumerateOutputs(options);
    if (this.selectedDeviceId && !outputs.some((device) => device.deviceId === this.selectedDeviceId)) await this.select('');
    return outputs;
  }
}
