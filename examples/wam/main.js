import './backing-track-player/BackingTrackPlayerElement.js';
import {BackingTrackMix} from './backing-track-player/BackingTrackMix.js';
import initializeWamHost from '../../third_party/wam-examples/packages/sdk/src/initializeWamHost.js';
import NamPlugin from '../../src/nam-wam/index.js';
import CabinetPlugin from '../../src/cabinet-wam/index.js';
import SourceManager, {DEFAULT_SOURCE_TRIM_DB} from './SourceManager.js';
import OutputDeviceManager from './OutputDeviceManager.js';
import {readAudioDevicePreferences, saveAudioDevicePreferences, resolveInputPreference} from './AudioDevicePreferences.js';
import {FxChain} from './FxChain.js';
import {FxRack} from './FxRack.js';
import {FxRackView} from './FxRackView.js';
import {TunerView} from './TunerView.js';
import {WamPluginRegistry} from './WamPluginRegistry.js';
import {PresetManager} from './presets/PresetManager.js';
import {PresetView} from './presets/PresetView.js';
import {IndexedDbPresetStorage} from './presets/PresetStorage.js';
import {FactoryAssets} from './presets/PresetAssets.js';
import {RemotePresetStorage} from './presets/RemotePresetStorage.js';
import {FactoryPresetStorage} from './presets/FactoryPresetStorage.js';
import {ApiClient} from './account/ApiClient.js';
import {AccountView} from './account/AccountView.js';
import {initLanguage, applyTranslations, onLanguageChange, t, localize, formatDb, formatNumber} from './ui/i18n.js';
import {localizeMessage, errorText} from './ui/hostMessages.js';
import {mountLanguageSwitch} from './ui/LanguageSwitch.js';
import {createToaster} from './ui/toast.js';
import {GettingStarted} from './ui/GettingStarted.js';
import {mountShortcutsHelp} from './ui/ShortcutsHelp.js';
import {VisualizerBackground} from './ui/VisualizerBackground.js';
const TONE3000_CALLBACK_CHANNEL = 'nam-a2-wam.tone3000.callback';
const TONE3000_CALLBACK_STORAGE_KEY = 'nam-a2-wam.tone3000.callback';

const $ = (selector) => document.querySelector(selector);
// Langue de l'interface (?lang=, choix mémorisé ou langue du navigateur), puis textes statiques du HTML.
initLanguage();
applyTranslations();
onLanguageChange(() => { applyTranslations(); relabelHost(); });
mountLanguageSwitch($('#languageSwitch'));
// Factory and TONE3000 NAM A2 captures are published at 48 kHz. Request the
// same rate so the WASM core does not reject otherwise valid models.
const context = new AudioContext({latencyHint: 'interactive', sampleRate: 48000});
let plugin;
let node;
let cabinetPlugin;
let cabinetNode;
let sourceManager;
let savedState;
const audioPreferences = readAudioDevicePreferences();
let selectedDeviceId = audioPreferences.inputDeviceId;
let selectedInputChannel = audioPreferences.inputChannel;
let liveInputEnabled = false;
let outputDeviceManager;
let chain, chainView, rack, backingPlayer, backingMix, guide;

// Panneau « Source audio » (entrée, fichier, sortie, session) : s'ouvre à gauche du rack.
// Son bouton garde son texte visible ; aria-expanded indique s'il est ouvert.
const sidebarToggle = $('#toggleSidebar');
function setSidebarOpen(open) {
  const sidebar = $('#hostSidebar');
  sidebar.hidden = !open;
  $('.host-shell').classList.toggle('sidebar-collapsed', !open);
  sidebarToggle.setAttribute('aria-expanded', String(open));
  if (open) guide?.complete('source');
}
sidebarToggle.onclick = () => setSidebarOpen($('#hostSidebar').hidden);
$('#closeSidebar').onclick = () => { setSidebarOpen(false); sidebarToggle.focus(); };
$('#hostSidebar').addEventListener('keydown', event => {
  if (event.key === 'Escape') { setSidebarOpen(false); sidebarToggle.focus(); }
});

// Messages de l'hôte : notification visible (toast) + #hostStatus, lu par les lecteurs d'écran.
const toaster = createToaster();
// Les messages anglais connus du moteur (FxChain, SourceManager…) sont affichés dans la langue choisie.
// Un texte calculé (() => t(…)) est gardé pour être retraduit au changement de langue (relabelHost).
let hostStatusText = () => $('#hostStatus').textContent;
function message(text, error = false) {
  hostStatusText = typeof text === 'function' ? text : () => localizeMessage(text);
  text = hostStatusText();
  $('#hostStatus').textContent = text;
  $('#hostStatus').classList.toggle('error', error);
  toaster.show(text, {error});
}
// Aide des raccourcis (bouton « ? Raccourcis » ou touche « ? ») ; elle permet aussi de revoir le guide.
mountShortcutsHelp({button: $('#shortcutsButton'), onShowGuide: () => guide?.show()});

// Textes calculés par l'hôte (pas de data-i18n possible) : recalculés à chaque changement de langue.
let discoveryText = () => '';
let channelStatus = () => t('input.channels.hint');
let channelNaming = null;
const detail = (error) => errorText(error);
function setChannelStatus(text) { channelStatus = text; $('#inputChannelStatus').textContent = text(); }
function channelLabel(index, {scarlett2i2}) {
  if (!scarlett2i2) return t('input.channels.numbered', {n: index + 1});
  return index < 2 ? t('input.channels.physical', {n: index + 1}) : t('input.channels.loopback', {n: index - 1});
}
function deviceOption(device, index, key) {
  const option = new Option(device.label || t(key, {n: index + 1}), device.deviceId);
  if (!device.label) Object.assign(option.dataset, {fallbackKey: key, fallbackN: String(index + 1)});
  return option;
}
// « Automated test results » et l'aide ?auto=1 gardent leur HTML anglais (tests) ; on les traduit ici.
function relabelValidation() {
  const summary = $('.validation-panel > summary');
  if (summary) summary.textContent = t('input.automated');
  const help = $('#autoHelp');
  if (help) { const code = document.createElement('code'); code.textContent = '?auto=1'; help.replaceChildren(t('input.autoHelpBefore'), ' ', code, '.'); }
}
function relabelHost() {
  relabelValidation();
  $('#hostStatus').textContent = hostStatusText();
  $('#discovery').textContent = discoveryText();
  $('#inputChannelStatus').textContent = channelStatus();
  const live = $('#audioSource').options[0];
  if (live?.value === 'live') live.text = t('input.live');
  const systemDefault = $('#outputDevice').options[0];
  if (systemDefault?.value === '') systemDefault.text = t('rack.systemDefault');
  for (const option of document.querySelectorAll('#inputDevice option[data-fallback-key], #outputDevice option[data-fallback-key]')) option.text = t(option.dataset.fallbackKey, {n: option.dataset.fallbackN});
  if (channelNaming) for (const option of $('#inputChannel').options) if (/^\d+$/u.test(option.value)) option.text = channelLabel(Number(option.value), channelNaming);
  syncLiveInputButton();
  syncModeButton();
  if (outputSupport) $('#outputSupport').textContent = outputSupport();
  showSourceTrim();
  if (savedState) showStateSize();
}
let outputSupport = null;
function setOutputSupport(text) { outputSupport = text; $('#outputSupport').textContent = text(); }
relabelValidation();

async function discoverFiles() {
  let files=[];
  try { const response = await fetch('/api/test-audio-files', {cache: 'no-store'}); if (response.ok) files=await response.json(); }
  catch { /* Optional development-host audio catalog; Factory catalogs are plugin manifests. */ }
  const selector = $('#audioSource');
  selector.replaceChildren(new Option(t('input.live'), 'live'));
  for (const filename of files) selector.add(new Option(filename, `file:${filename}`));
  discoveryText = () => (files.length ? t('input.filesFound', {count: files.length}) : t('input.noCatalog'));
  $('#discovery').textContent = discoveryText();
  return files;
}

async function refreshDevices(requestPermission = false) {
  const previous = selectedDeviceId || $('#inputDevice').value;
  const inputs = await sourceManager.enumerateInputs({requestPermission});
  const selector = $('#inputDevice');
  selector.replaceChildren();
  inputs.forEach((device, index) => selector.add(deviceOption(device, index, 'input.device')));
  const choice = resolveInputPreference(inputs, previous, selectedInputChannel);
  selector.value = choice.deviceId;
  selectedInputChannel = choice.channel;
  selectedDeviceId = selector.value;
  if (!inputs.length) message(() => t('status.noInput'), true);
  return inputs;
}

async function refreshOutputs(options = {}) {
  const outputs = await outputDeviceManager.refresh(options);
  await outputDeviceManager.restorePreferred(outputs);
  const selector = $('#outputDevice');
  selector.replaceChildren(new Option(t('rack.systemDefault'), ''));
  outputs.forEach((device, index) => selector.add(deviceOption(device, index, 'input.outputDevice')));
  selector.value = outputs.some((device) => device.deviceId === outputDeviceManager.selectedDeviceId) ? outputDeviceManager.selectedDeviceId : '';
  if (outputs.length && outputs.every((device) => !device.label)) {
    setOutputSupport(() => t('input.hiddenOutputs'));
  }
  return outputs;
}

/** Le navigateur cache les sorties audio jusqu'à l'accord du micro : il faut donc relire la liste après. */
async function refreshOutputsAfterPermission() {
  if (!outputDeviceManager.supported) return;
  try { await refreshOutputs(); }
  catch (error) { console.warn('Output devices could not be refreshed.', error); }
}

function refreshInputChannels(channelCount=1,deviceLabel='') {
  const count=Math.max(1,Math.trunc(Number(channelCount)||1)),selector=$('#inputChannel'),scarlett2i2=/scarlett\s*2i2/iu.test(deviceLabel)&&count>=4;
  channelNaming={scarlett2i2};
  selector.replaceChildren(...Array.from({length:count},(_,index)=>new Option(channelLabel(index,channelNaming),String(index))));
  selectedInputChannel=Math.min(selectedInputChannel,count-1);
  selector.value=String(selectedInputChannel);
  $('#inputChannelRow').hidden=false;
  if(chain)chain.lane.input.channelIndex=selectedInputChannel;
  rack?.changed();
  setChannelStatus(()=>count===1?t('input.channels.mono'):t('input.channels.available',{count}));
}

async function detectSelectedInputChannels() {
  if (liveInputEnabled || $('#audioSource').value !== 'live' || !$('#inputDevice').options.length) return;
  const probingDevice = selectedDeviceId;
  $('#inputChannel').replaceChildren(localize(new Option('', ''), {text: 'input.channels.detecting'}));
  $('#inputChannel').disabled = true;
  $('#inputChannelRow').hidden = false;
  setChannelStatus(()=>t('input.channels.detectingStatus'));
  try {
    const input = await sourceManager.activateLive(probingDevice, 0, {monitor:false});
    if (input) await refreshOutputsAfterPermission();
    if (input && selectedDeviceId === probingDevice && !liveInputEnabled && $('#audioSource').value === 'live') {
      refreshInputChannels(input.channelCount,input.label);
      $('#inputChannel').disabled = false;
    }
  } catch(error) {
    if (selectedDeviceId === probingDevice && !liveInputEnabled && $('#audioSource').value === 'live') {
      $('#inputChannel').replaceChildren(localize(new Option('', ''), {text: 'input.channels.unavailable'}));
      setChannelStatus(()=>t('input.channels.cannotDetect',{detail:detail(error)}));
    }
  }
}

/** Valeur du gain d'entrée affichée au format de la langue. */
function showSourceTrim(value = $('#sourceTrim').value) {
  $('#sourceTrimValue').textContent = formatDb(value);
}

function syncSourceTrim() {
  const value = sourceManager.activeTrimDb;
  $('#sourceTrim').value = value;
  $('#sourceTrim').dispatchEvent(new Event('change'));
  showSourceTrim(value);
}

function showStateSize() {
  $('#stateSize').textContent = t('input.stateBytes', {count: new TextEncoder().encode(JSON.stringify(savedState)).byteLength});
}

function syncModeButton() {
  const modeButton = $('#uiMode');
  if (!rack) return;
  modeButton.textContent = t(`ui.mode.${rack.uiMode}`);
  modeButton.setAttribute('aria-pressed', String(rack.uiMode === 'full'));
  modeButton.title = t(`ui.modeTitle.${rack.uiMode}`);
}

function setPlayerEnabled(enabled) {
  for (const control of document.querySelectorAll('.player-control')) control.disabled = !enabled;
  $('#playerPanel').hidden = !enabled;
  $('#inputDevice').disabled = enabled;
  $('#inputChannel').disabled = enabled;

}

function syncLiveInputButton() {
  const button = $('#enableLive');
  button.textContent = localizeMessage(liveInputEnabled ? 'Disable live input' : 'Enable live input');
  button.setAttribute('aria-pressed', String(liveInputEnabled));
  button.classList.toggle('live-active', liveInputEnabled);
}

async function activateSelectedLiveInput() {
  if (!selectedDeviceId) await refreshDevices(true);
  if (!selectedDeviceId) throw new Error(t('status.noInput'));
  const stream = await sourceManager.activateLive(selectedDeviceId, selectedInputChannel);
  if (!stream) return false;
  const activeInput = sourceManager.liveInput;
  refreshInputChannels(activeInput?.channelCount, activeInput?.label);
  $('#inputChannel').disabled = false;
  if (activeInput?.channelCount === 1) {
    const diagnostics = sourceManager.captureDiagnostics;
    setChannelStatus(() => t('input.channels.monoDetail', {device: activeInput.label || t('input.channels.selected'), requested: diagnostics.requestedChannels, detail: diagnostics.channelNegotiationError ? localizeMessage(diagnostics.channelNegotiationError) : t('input.channels.noStereo')}));
  }
  liveInputEnabled = true;
  syncLiveInputButton();
  syncSourceTrim();
  guide?.complete('live');
  await refreshOutputsAfterPermission();
  message(() => t('live.active', {device: activeInput?.label || $('#inputDevice').selectedOptions[0]?.textContent || selectedDeviceId, channel: Number(activeInput?.channelIndex || 0) + 1, count: activeInput?.channelCount || 1}));
  return true;
}

async function disableLiveInput(status = () => t('live.disabled')) {
  await sourceManager.disconnectCurrent();
  liveInputEnabled = false;
  syncLiveInputButton();
  message(status);
}

async function selectSource() {
  const value = $('#audioSource').value;
  if (value === 'live') {
    setPlayerEnabled(false);
    await disableLiveInput(() => t('live.ready'));
  } else {
    liveInputEnabled = false;
    syncLiveInputButton();
    setPlayerEnabled(true);
    const filename = value.slice(5);
    await sourceManager.activateFile(`./assets/audio/${encodeURIComponent(filename)}`);
    syncSourceTrim();
    message(() => t('status.fileReady', {file: filename}));
  }
}

async function initialize() {
  if (context.sampleRate !== 48000) {
    message(() => t('status.sampleRate', {rate: formatNumber(context.sampleRate)}));
  }
  NamPlugin.configureTone3000(window.NAM_A2_WAM_CONFIG?.tone3000 || {});
  CabinetPlugin.configureTone3000(window.NAM_A2_WAM_CONFIG?.tone3000 || {});
  const [groupId] = await initializeWamHost(context, 'nam-a2-phase3-host');
  plugin = await NamPlugin.createInstance(groupId, context, {});
  node = plugin.audioNode;
  cabinetPlugin = await CabinetPlugin.createInstance(groupId, context, {});
  cabinetNode = cabinetPlugin.audioNode;
  node.onprocessorerror = (event) => { window.phase3ProcessorError = 'AudioWorklet processor error'; message(() => t('status.processorError'), true); };
  const registry=new WamPluginRegistry();
  try{await registry.load(new URL('./wamPlugins/plugins.json',import.meta.url));}catch(error){message(error.message,true);}
  chain=new FxChain({context,registry,groupId});
  await chain.initialize(plugin,cabinetPlugin);
  plugin.toneSession.identity='nam';cabinetPlugin.toneSession.identity='cabinet';
  await Promise.all([plugin.toneSession.complete(),cabinetPlugin.toneSession.complete()]);
  sourceManager = new SourceManager({audioContext: context, wamNode: chain.input, player: $('#player')});
  outputDeviceManager = new OutputDeviceManager({audioContext: context});
  window.phase3Debug = {context, node, plugin, cabinetNode, cabinetPlugin, sourceManager, outputDeviceManager, chain};
  rack=new FxRack({context,a:chain,source:sourceManager,createLane:async()=>{
    let nam,cab,b;
    try{
      nam=await NamPlugin.createInstance(groupId,context,{});
      cab=await CabinetPlugin.createInstance(groupId,context,{});
      b=new FxChain({context,registry,groupId});await b.initialize(nam,cab,'b-');
      nam.toneSession.identity='b-nam';cab.toneSession.identity='b-cabinet';return b;
    }catch(error){if(b)b.destroy();else{nam?.audioNode.destroy?.();cab?.audioNode.destroy?.();}throw error;}
  }});
  await rack.setUiMode('beginner');
  window.phase3Debug.rack=rack;
  backingPlayer=document.createElement('backing-track-player');document.querySelector('.fx-rack').after(backingPlayer);
  await backingPlayer.initialize({audioContext:context});backingMix=new BackingTrackMix(context,rack.output,backingPlayer);
  Object.assign(window.phase3Debug,{backingPlayer,backingMix});
  chainView=new FxRackView(rack,message);
  window.phase3Debug.tuner=new TunerView({context,registry,groupId,input:chain.input,button:$('#tunerButton')});
  // Fond animé (option, désactivé par défaut) : lit ce qu'on entend (ampli + backing track), sans le modifier.
  window.phase3Debug.visualizer=new VisualizerBackground({button:$('#visualizerButton'),context,source:backingMix.output,notify:message});
  // Presets (projet étudiant) : tout le rack A+B, modèles/IR par référence, stockage IndexedDB.
  const browserPresets=new IndexedDbPresetStorage();
  const presetManager=new PresetManager({rack,storage:browserPresets,
    factory:FactoryAssets.fromPlugins({namPlugin:plugin,cabinetPlugin,context}),
    nameForUri:uri=>registry.records.find(record=>record.catalogue?.uri===uri||record.entryUrl===uri)?.name,
    beforeLoad:()=>chainView.close(),interactionTarget:document});
  window.phase3Debug.presets=presetManager;
  // Presets d'usine (lecture seule) : sons prêts à jouer livrés avec l'appli, chargés à la demande.
  presetManager.setStorage('factory',new FactoryPresetStorage(()=>import('./presets/factoryPresets.js').then(module=>module.FACTORY_PRESETS)));
  // Comptes (projet étudiant) : client de l'API server/ + fenêtre Account. La session enregistrée
  // est revérifiée auprès du serveur en arrière-plan (sans bloquer le démarrage de l'audio).
  // Sans URL d'API (ancien config.js), seule la fonction Account est désactivée, pas l'hôte.
  const apiUrl=window.NAM_A2_WAM_CONFIG?.api?.baseUrl;
  const api=apiUrl?new ApiClient({baseUrl:apiUrl}):null;
  new PresetView({manager:presetManager,button:$('#presetsButton'),label:$('#presetCurrent'),message,accountUser:()=>api?.user});
  if(api){
    window.phase3Debug.api=api;
    new AccountView({api,button:$('#accountButton'),label:$('#accountName'),message});
    // Presets en ligne : le stockage « My account » n'est branché que pendant une session
    // (les modèles/IR déjà présents dans ce navigateur servent de cache).
    const accountPresets=new RemotePresetStorage({api,cache:browserPresets});
    // Onglet Explore : presets publics de tous les utilisateurs, consultables même sans compte.
    presetManager.setStorage('public',new RemotePresetStorage({api,cache:browserPresets,readOnly:true}));
    let signedIn=null;
    const syncAccount=()=>{if(api.loggedIn===signedIn)return;signedIn=api.loggedIn;accountPresets.clear();presetManager.setAccountStorage(signedIn?accountPresets:null);};
    api.addEventListener('change',syncAccount);syncAccount();
    // Une session refusée (401) est déjà signalée par l'événement 'expired' de l'AccountView.
    api.refresh().catch(error=>{if(error.status!==401)message(() => t('account.failed',{detail:error.message}),true);});
  }else{$('#accountButton').title=t('account.unconfigured');onLanguageChange(()=>{$('#accountButton').title=t('account.unconfigured');});}
  const modeButton=$('#uiMode');modeButton.disabled=false;
  modeButton.onclick=async()=>{
    modeButton.disabled=true;chainView.close();
    try{
      await rack.setUiMode(rack.uiMode==='beginner'?'full':'beginner');
      document.body.dataset.uiMode=rack.uiMode;
      syncModeButton();
    }catch(error){message(error.message,true);}finally{modeButton.disabled=false;}
  };
  await discoverFiles();
  await refreshDevices(false);
  if (outputDeviceManager.supported) {
    outputDeviceManager.setPreferred(audioPreferences.outputDeviceId);
    await refreshOutputs({includeAuthorized:false});
    setOutputSupport(() => t('input.outputSupported'));
  } else {
    $('#outputDevice').disabled = true;
    $('#authorizeOutput').disabled = true;
    setOutputSupport(() => t('input.outputUnsupported'));
  }
  $('#authorizeOutput').hidden = !outputDeviceManager.authorizationSupported;
  setPlayerEnabled(false);
  syncLiveInputButton();
  syncModeButton();
  showSourceTrim(); // le HTML part de « 0.0 dB »
  let deviceRefresh = Promise.resolve();
  let wasRunning = context.state === 'running';
  let recovery = null;
  const recoverAudio = () => {
    if (recovery) return recovery;
    $('#recoverAudio').hidden = false;
    $('#recoverAudio').disabled = true;
    recovery = (async () => {
      // A broken renderer may leave a browser promise pending indefinitely.
      let timer;
      try {
        await Promise.race([outputDeviceManager.recover(), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(t('status.recoveryTimeout'))), 4000);
        })]);
        $('#outputDevice').value = '';
        $('#recoverAudio').hidden = true;
        message(() => t('status.recovered'));
      } catch (error) { message(error.message, true); }
      finally { clearTimeout(timer); $('#recoverAudio').disabled = false; recovery = null; }
    })();
    return recovery;
  };
  $('#recoverAudio').onclick = recoverAudio;
  context.addEventListener('statechange', () => {
    if (context.state === 'running') { wasRunning = true; return; }
    if (outputDeviceManager.switching) return; // Changer de sortie suspend le son un instant : ce n'est pas une panne.
    if (wasRunning && (liveInputEnabled || !$('#player').paused || backingPlayer?.engine.playing)) {
      message(() => t('status.engineState', {state: context.state}), true);
      recoverAudio();
    }
  });
  navigator.mediaDevices?.addEventListener?.('devicechange', () => {
    deviceRefresh = deviceRefresh.catch(() => {}).then(async () => {
    const wasLive = liveInputEnabled;
    const old = selectedDeviceId;
    const devices = await refreshDevices(false);
    if (wasLive && !devices.some((device) => device.deviceId === old)) {
      await disableLiveInput(() => t('live.disconnected'));
      refreshInputChannels();
    }
    if (outputDeviceManager.supported) await refreshOutputs({includeAuthorized: false});
    if (wasRunning && context.state !== 'running') await recoverAudio();
    }).catch(async (error) => { message(() => t('status.deviceChangeFailed', {detail: detail(error)}), true); await recoverAudio(); });
  });
  $('#audioSource').onchange = () => selectSource().catch((error) => message(error.message, true));
  $('#chainOutputGain').oninput=()=>{
    const db=chain.setOutputDb($('#chainOutputGain').value);
    $('#chainOutputGainValue').textContent=formatDb(db);
  };
  $('#sourceTrim').oninput = () => {
    const value = sourceManager.setTrimDb(Number($('#sourceTrim').value), $('#audioSource').value === 'live' ? 'live' : 'file');
    showSourceTrim(value);
  };
  $('#chainInputReset').onclick=()=>{
    const mode=$('#audioSource').value==='live'?'live':'file';
    $('#sourceTrim').value=DEFAULT_SOURCE_TRIM_DB[mode];
    $('#sourceTrim').dispatchEvent(new Event('input',{bubbles:true}));
  };
  $('#chainOutputReset').onclick=()=>{
    $('#chainOutputGain').value=0;
    $('#chainOutputGain').dispatchEvent(new Event('input',{bubbles:true}));
  };
  $('#enableLive').disabled=false;
  $('#enableLive').onclick = async () => {
    $('#enableLive').disabled=true;
    try {
      if (liveInputEnabled) {
        await disableLiveInput();
        return;
      }
      $('#audioSource').value='live';
      setPlayerEnabled(false);
      const resumed=context.resume();
      await selectSource();
      await resumed;
      if (!$('#inputDevice').value) await refreshDevices(true);
      else selectedDeviceId=$('#inputDevice').value;
      await activateSelectedLiveInput();
    }
    catch (error) { liveInputEnabled=false; syncLiveInputButton(); message(error.message, true); if($('#hostSidebar').hidden)sidebarToggle.click(); }
    finally { $('#enableLive').disabled=false; }
  };
  $('#inputDevice').onchange = async () => {
    selectedDeviceId = $('#inputDevice').value;
    selectedInputChannel=0;
    saveAudioDevicePreferences({inputDeviceId:selectedDeviceId,inputChannel:0});
    refreshInputChannels();
    setChannelStatus(()=>t('input.channels.deviceHint'));
    if ($('#audioSource').value !== 'live') return;
    if (!liveInputEnabled) {
      await detectSelectedInputChannels();
      return;
    }
    try {
      await context.resume();
      await activateSelectedLiveInput();
    } catch(error) { await disableLiveInput(); message(() => t('status.selectInputFailed',{detail:detail(error)}),true); }
  };
  $('#inputChannel').onchange=async()=>{
    selectedInputChannel=Math.max(0,Number($('#inputChannel').value)||0);
    chain.lane.input.channelIndex=selectedInputChannel;
    saveAudioDevicePreferences({inputDeviceId:selectedDeviceId,inputChannel:selectedInputChannel});
    if($('#audioSource').value!=='live'||!selectedDeviceId||!liveInputEnabled)return;
    try{sourceManager.selectLiveChannel(selectedInputChannel);}
    catch(error){await disableLiveInput();message(() => t('status.selectChannelFailed',{detail:detail(error)}),true);}
  };
  $('#outputDevice').onchange = async () => {
    outputDeviceManager.setPreferred(''); // Le choix fait à la main passe avant celui mémorisé.
    try { await outputDeviceManager.select($('#outputDevice').value); saveAudioDevicePreferences({outputDeviceId:outputDeviceManager.selectedDeviceId}); }
    catch (error) {
      if (wasRunning && context.state !== 'running') await recoverAudio();
      message(() => t('status.selectOutputFailed', {detail: detail(error)}), true);
      await refreshOutputs();
    }
  };
  $('#authorizeOutput').onclick = async () => {
    try { await context.resume(); await outputDeviceManager.authorize(); await refreshOutputs(); saveAudioDevicePreferences({outputDeviceId:outputDeviceManager.selectedDeviceId}); }
    catch (error) { message(() => t('status.authorizeFailed', {detail: detail(error)}), true); }
  };
  $('#play').onclick = async () => { await context.resume(); await $('#player').play(); };
  $('#pause').onclick = () => $('#player').pause();
  $('#stop').onclick = () => { $('#player').pause(); $('#player').currentTime = 0; };
  $('#loop').onchange = () => { $('#player').loop = $('#loop').checked; };
  $('#seek').oninput = () => { if (Number.isFinite($('#player').duration)) $('#player').currentTime = Number($('#seek').value) * $('#player').duration; };
  $('#player').ontimeupdate = () => { if (Number.isFinite($('#player').duration) && $('#player').duration) $('#seek').value = $('#player').currentTime / $('#player').duration; };
  $('#saveState').onclick = async () => {
    savedState = {...await rack.getState(),backingTrack:backingPlayer.getState()};
    showStateSize();
  };
  $('#restoreState').onclick = async () => {
    if (!savedState) return message(() => t('status.saveStateFirst'), true);
    chainView.close();
    try{await rack.setState(savedState);syncSourceTrim();if(savedState.backingTrack)await backingPlayer.setState(savedState.backingTrack);}
    catch(error){message(() => t('status.restoreFailed',{detail:detail(error)}),true);return;}
    message(() => t('status.restored'));
  };
  message(() => t('status.ready'));
  // Guide de démarrage : chaque étape fait l'action, et se coche quand elle a vraiment eu lieu.
  guide=new GettingStarted({root:$('#gettingStarted'),actions:{
    source:()=>{setSidebarOpen(true);$('#audioSource').focus();},
    live:()=>$('#enableLive').click(),
    // setSource() ne renvoie pas toujours une promesse : try/await plutôt que .catch().
    preset:async()=>{try{await presetManager.setSource('factory');}catch{/* onglet indisponible : la fenêtre s'ouvre quand même */}$('#presetsButton').click();},
  }});
  presetManager.addEventListener('change',()=>{if(presetManager.current)guide.complete('preset');});
  $('#player').addEventListener('play',()=>guide.complete('live'));
  $('#audioSource').addEventListener('change',()=>guide.complete('source'));
  // Programmatic selection during refreshDevices does not fire onchange.
  // Probe the initially displayed device too, after all controls are ready.
  if (!new URLSearchParams(location.search).has('auto')) void detectSelectedInputChannels();
  if (new URLSearchParams(location.search).has('auto')) await automatedValidation();
}

async function waitQuanta(count) {
  const seconds = count * 128 / context.sampleRate;
  await new Promise((resolve) => setTimeout(resolve, seconds * 1000 + 100));
}

async function compareConvolverReference(ir) {
  const signalLength = 512;
  const outputLength = ir.length + signalLength - 1;
  const offline = new OfflineAudioContext(1, outputLength, context.sampleRate);
  const signal = offline.createBuffer(1, signalLength, context.sampleRate);
  const input = signal.getChannelData(0);
  for (let i = 0; i < signalLength; ++i) input[i] = 0.04 * Math.sin(0.071 * i) + (i === 0 ? 0.5 : 0);
  const irBuffer = offline.createBuffer(1, ir.length, context.sampleRate);
  irBuffer.copyToChannel(ir, 0);
  const convolver = offline.createConvolver();
  convolver.normalize = false;
  convolver.buffer = irBuffer;
  const source = offline.createBufferSource(); source.buffer = signal; source.connect(convolver).connect(offline.destination); source.start();
  const actual = (await offline.startRendering()).getChannelData(0);
  const checked = Math.min(4096, outputLength);
  let maxError = 0, sumSquares = 0;
  for (let n = 0; n < checked; ++n) {
    let expected = 0;
    const first = Math.max(0, n - ir.length + 1), last = Math.min(signalLength - 1, n);
    for (let k = first; k <= last; ++k) expected += input[k] * ir[n - k];
    const error = actual[n] - expected;
    maxError = Math.max(maxError, Math.abs(error)); sumSquares += error * error;
  }
  return {normalize:false, checkedSamples:checked, maxError, rmsError:Math.sqrt(sumSquares / checked)};
}

async function automatedValidation() {
  await context.resume();
  const oscillator = new OscillatorNode(context, {frequency: 220});
  const gain = new GainNode(context, {gain: 0.05});
  oscillator.connect(gain).connect(node);
  oscillator.start();
  const container = await fetch('../../third_party/NeuralAmpModelerCore/example_models/A2.nam').then((r) => r.json());
  const full = JSON.stringify(container.config.submodels[1].model);
  const lite = JSON.stringify(container.config.submodels[0].model);
  const first = await node.loadModelText(full, 'A2-Full.nam');
  const irResponse = await fetch('../../src/cabinet-wam/IRs/TWIN%20REVERB%20__%20CLEAN.wav');
  const irBuffer = await context.decodeAudioData(await irResponse.arrayBuffer());
  const cabinetLoad = await cabinetNode.loadImpulseResponse(irBuffer.getChannelData(0), 'TWIN REVERB __ CLEAN.wav');
  const convolverReference = await compareConvolverReference(irBuffer.getChannelData(0));
  const stateValues = {inputGain:6,outputGain:-3,bypass:0,noise:-42,noiseEnabled:0,bass:7.2,middle:3.4,treble:8.1,
    toneEnabled:0,eqEnabled:1,eqPre:1,eq1Freq:85,eq1Gain:2.5,eq1Q:.8,eq2Freq:230,eq2Gain:-3,eq2Q:1.2,
    eq3Freq:710,eq3Gain:1.5,eq3Q:1.6,eq4Freq:1750,eq4Gain:4,eq4Q:.9,eq5Freq:4100,eq5Gain:-2,eq5Q:2.1,
    eq6Freq:9200,eq6Gain:3.5,eq6Q:.65};
  const wamValues = (values) => Object.fromEntries(Object.entries(values).map(([id,value])=>[id,{id,value,normalized:false}]));
  await node.setParameterValues(wamValues(stateValues));
  const state = await node.getState();
  await node.loadModelText(lite, 'A2-Lite.nam');
  await node.setParameterValues(wamValues(Object.fromEntries(Object.keys(stateValues).map((id)=>[id,0]))));
  await node.setState(state);
  const restored = await node.getState();
  await node.startDiagnostic();
  await cabinetNode.startDiagnostic();
  await waitQuanta(4000);
  const performance = await node.stopDiagnostic();
  const cabinetPerformance = await cabinetNode.stopDiagnostic();
  oscillator.stop(); gain.disconnect();
  let mismatchRejected = false;
  const mismatch = structuredClone(container.config.submodels[1].model);
  mismatch.sample_rate = context.sampleRate === 48000 ? 44100 : 48000;
  try { await node.loadModelText(JSON.stringify(mismatch), 'mismatch.nam'); }
  catch (error) { mismatchRejected = /sample-rate mismatch/.test(error.message); }
  const params = await node.getParameterValues(false);
  const status = await node.getNamStatus();
  const stateParametersRestored = Object.entries(stateValues).every(([id,value])=>Math.abs(params[id].value-value)<1e-5);
  window.phase3Result = {first, performance, cabinetLoad, convolverReference, cabinetPerformance, cabinetStatus:await cabinetNode.getCabinetStatus(), mismatchRejected, status,
    stateRestored: restored.model?.name === 'A2-Full.nam' && stateParametersRestored,
    stateParametersRestored,
    discoveredFiles: [...$('#audioSource').options].slice(1).map((option) => option.textContent),
    cabinetUsesOneAudioWorkletNode:cabinetNode instanceof AudioWorkletNode, completedAt:new Date().toISOString()};
  $('#automatedResult').textContent = JSON.stringify(window.phase3Result, null, 2);
  document.documentElement.dataset.phase3 = 'complete';
}

// TONE3000 may deliberately use `noopener` on the hosted picker link.  In
// that case the callback tab has no opener, but it is still on this same
// origin and can relay through BroadcastChannel.
const tone3000PopupCallback = /[?&](?:code|error|canceled)=/u.test(window.location.search);
const tone3000HasOpener = Boolean(window.opener && window.opener !== window);
const tone3000PopupMode = sessionStorage.getItem('nam-a2-wam.tone3000.popup') === '1';
const tone3000SameTabCallback = tone3000PopupCallback && !tone3000HasOpener &&
  !tone3000PopupMode &&
  Boolean(sessionStorage.getItem('nam-a2-wam.tone3000.state'));
if (tone3000PopupCallback && (tone3000HasOpener || tone3000PopupMode || !tone3000SameTabCallback)) {
  const callback = {type:TONE3000_CALLBACK_CHANNEL, href:window.location.href};
  try {
    localStorage.setItem(TONE3000_CALLBACK_STORAGE_KEY, JSON.stringify({...callback, nonce: `${Date.now()}-${Math.random()}`}));
    window.setTimeout(() => localStorage.removeItem(TONE3000_CALLBACK_STORAGE_KEY), 2000);
  } catch { /* Continue with the channel/opener relays if storage is unavailable. */ }
  if (typeof BroadcastChannel === 'function') {
    const channel = new BroadcastChannel(TONE3000_CALLBACK_CHANNEL);
    // The host may need one event-loop turn to receive the callback after the
    // redirect. Repeat briefly so a slow tab activation does not lose it.
    [0, 150, 500, 1000].forEach((delay) => window.setTimeout(() => channel.postMessage(callback), delay));
    window.setTimeout(() => channel.close(), 1500);
  }
  if (window.opener && !window.opener.closed) window.opener.postMessage(callback, window.location.origin);
  const note = document.createElement('p');
  note.style.cssText = 'font:16px system-ui;padding:2rem';
  note.textContent = t('status.returning');
  document.body.replaceChildren(note);
  window.setTimeout(() => window.close(), 1600);
} else {
  // Some embedded browsers collapse window.open() into the current tab. In
  // that case sessionStorage survives and initialize() lets the plugin GUI
  // consume the callback directly from window.location.
  initialize().catch((error) => { window.phase3Error = String(error.stack || error); message(window.phase3Error, true); document.documentElement.dataset.phase3 = 'error'; });
}
