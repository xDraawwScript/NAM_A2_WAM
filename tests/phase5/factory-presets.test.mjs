import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {IDBFactory} from 'fake-indexeddb';
import {FACTORY_PRESETS} from '../../examples/wam/presets/factoryPresets.js';
import {FactoryPresetStorage} from '../../examples/wam/presets/FactoryPresetStorage.js';
import {PresetManager} from '../../examples/wam/presets/PresetManager.js';
import {IndexedDbPresetStorage} from '../../examples/wam/presets/PresetStorage.js';
import {validatePreset, rackEntries} from '../../examples/wam/presets/PresetFormat.js';
import {collectAssetRefs} from '../../examples/wam/presets/PresetAssets.js';
import {makeRackState, FakeRack} from './fixtures.mjs';

const json = async (path) => JSON.parse(await readFile(new URL(`../../${path}`, import.meta.url), 'utf8'));

test('the factory catalogue has 12 valid, uniquely named, read-only presets', () => {
  // 7 sons de la mission 6 + 5 sons de morceaux (Killing in the Name, son solo, My Own Summer, Monster, No More Tears).
  assert.equal(FACTORY_PRESETS.length, 12);
  const names = FACTORY_PRESETS.map((preset) => preset.name);
  assert.equal(new Set(names).size, names.length, 'unique names');
  for (const preset of FACTORY_PRESETS) {
    const valid = validatePreset(preset);
    assert.match(valid.id, /^factory:[a-z0-9-]+$/u);
    assert.ok(valid.description.length > 20, `${valid.name} has a description`);
    assert.ok(valid.tags.length > 0, `${valid.name} has tags`);
  }
});

test('every factory reference points to a REAL bundled model/IR with the same hash', async () => {
  const models = new Map((await json('src/nam-wam/models-manifest.json')).assets.map((asset) => [asset.id, asset]));
  const irs = new Map((await json('src/cabinet-wam/irs-manifest.json')).assets.map((asset) => [asset.id, asset]));
  for (const preset of FACTORY_PRESETS) {
    const refs = collectAssetRefs(preset.rack);
    assert.ok(refs.length >= 2, `${preset.name}: amp model + cabinet IR`);
    for (const ref of refs) {
      assert.equal(ref.source, 'factory', `${preset.name}: factory references only, never copied data`);
      const asset = (ref.kind === 'nam' ? models : irs).get(ref.id);
      assert.ok(asset, `${preset.name}: ${ref.id} exists in the ${ref.kind} manifest`);
      assert.equal(ref.contentHash, asset.contentHash, `${preset.name}: same file (hash)`);
    }
  }
});

test('every pedal of the factory presets exists in the plugin catalogue', async () => {
  const catalogue = new Set((await json('examples/wam/wamPlugins/plugins.json')).plugins.map((entry) => (typeof entry === 'string' ? entry : entry.uri)));
  for (const preset of FACTORY_PRESETS) {
    for (const entry of rackEntries(preset.rack).filter((item) => item.kind === 'effect')) {
      assert.ok(catalogue.has(entry.pluginUri), `${preset.name}: ${entry.pluginUri} is a bundled pedal`);
    }
  }
});

test('factory presets are portable: no machine-specific URL, no input trim, no device', () => {
  const text = JSON.stringify(FACTORY_PRESETS);
  assert.doesNotMatch(text, /localhost|127\.0\.0\.1|file:|"imageUrl"/u, 'no URL computed from the developer page');
  assert.doesNotMatch(text, /sourceTrim|deviceId|"token"/u);
});

test('the generator recipes and the generated catalogue match', async () => {
  const source = await readFile(new URL('../../tools/factory-presets/generate-factory-presets.js', import.meta.url), 'utf8');
  for (const preset of FACTORY_PRESETS) assert.ok(source.includes(`id: '${preset.id.replace('factory:', '')}'`), `${preset.id} has a recipe`);
});

test('FactoryPresetStorage: list, get returns a copy, and refuses invalid catalogues', async () => {
  const storage = new FactoryPresetStorage(FACTORY_PRESETS);
  const list = await storage.list();
  assert.deepEqual(list.map((item) => item.name), FACTORY_PRESETS.map((preset) => preset.name));
  assert.equal('rack' in list[0], false);
  const copy = await storage.get(list[0].id);
  copy.name = 'Hacked';
  assert.equal((await storage.get(list[0].id)).name, FACTORY_PRESETS[0].name, 'the shipped preset cannot be modified');
  assert.equal(await storage.get('factory:unknown'), null);
  assert.equal(await storage.getAsset('any'), null);
  assert.throws(() => new FactoryPresetStorage([{...FACTORY_PRESETS[0], id: 'not-factory'}]), /must start with "factory:"/);
  const external = structuredClone(FACTORY_PRESETS[0]);
  rackEntries(external.rack).find((entry) => entry.state?.model).state.model.assetRef = {source: 'store', kind: 'nam', hash: 'a'.repeat(64)};
  assert.throws(() => new FactoryPresetStorage([external]), /non-factory asset/);
});

test('load a factory preset, tweak it, save it as MY preset; the factory one never changes', async () => {
  // Bibliothèque d'usine simulée : renvoie un contenu pour n'importe quel identifiant d'usine.
  const factoryAssets = {
    findNamByHash: async () => null, findIrById: async (id) => ({id, contentHash: 'x'}),
    loadNamText: async (id) => JSON.stringify({id}), loadIrSamples: async () => Float32Array.from([0.5, 0.25]),
  };
  const rack = new FakeRack(await makeRackState());
  const manager = new PresetManager({rack, storage: new IndexedDbPresetStorage({indexedDB: new IDBFactory()}), factory: factoryAssets, checkDelay: 0});
  manager.setStorage('factory', new FactoryPresetStorage(FACTORY_PRESETS));
  manager.setSource('factory');
  const fuzz = FACTORY_PRESETS.find((preset) => preset.id === 'factory:fuzz-muff');
  const {warnings} = await manager.load(fuzz.id);
  assert.deepEqual(warnings, []);
  assert.deepEqual(manager.current, {id: fuzz.id, name: 'Fuzz Muff', source: 'factory'});
  assert.ok(rack.setStates.at(-1).a.entries.some((entry) => entry.pluginUri === './BigMuff/index.js'), 'the Big Muff pedal is in the chain');
  await assert.rejects(manager.overwrite(), /read-only/);
  await assert.rejects(manager.saveAs({name: 'x'}), /read-only/);
  await assert.rejects(manager.rename(fuzz.id, 'x'), /read-only/);
  manager.setSource('browser');
  const mine = await manager.saveAs({name: 'My fuzz'});
  assert.deepEqual(manager.current, {id: mine.id, name: 'My fuzz', source: 'browser'});
  assert.equal((await manager.storages.factory.get(fuzz.id)).name, 'Fuzz Muff');
});

test('the catalogue matches the generator recipes, and every description is translated', async () => {
  const {RECIPES} = await import('../../tools/factory-presets/generate-factory-presets.js');
  const {t, setLanguage, hasKey} = await import('../../examples/wam/ui/i18n.js');
  assert.deepEqual(FACTORY_PRESETS.map((preset) => preset.id), RECIPES.map((recipe) => `factory:${recipe.id}`), 'regenerate factoryPresets.js after editing a recipe');
  for (const [index, recipe] of RECIPES.entries()) {
    const preset = FACTORY_PRESETS[index];
    assert.deepEqual([preset.name, preset.description, preset.tags], [recipe.name, recipe.description, recipe.tags], recipe.id);
    const key = `presets.factory.${recipe.id}`;
    assert.ok(hasKey(key, 'en') && hasKey(key, 'fr'), `${key} translated`);
    // Seuls les guillemets et l'apostrophe typographiques peuvent différer du texte du fichier.
    setLanguage('en');
    assert.equal(t(key).replace(/[“”]/gu, '"').replace(/’/gu, "'"), recipe.description, `${key} (en) = description`);
  }
  // Pitch shifter du solo : fenêtre 150 ms (la seule mesurée propre à +2 octaves, voir la recette).
  const solo = RECIPES.find((recipe) => recipe.id === 'killing-in-the-name-solo');
  assert.deepEqual(solo.pedals.map((pedal) => pedal.values['/DualPitchShifter/WindowSize']), [150, 150]);
});

test('a lazily loaded catalogue: nothing is loaded until used, and a bad catalogue only fails the Factory tab', async () => {
  let loads = 0;
  const lazy = new FactoryPresetStorage(async () => { loads++; return FACTORY_PRESETS; });
  assert.equal(loads, 0, 'nothing loaded at startup');
  assert.equal((await lazy.list()).length, FACTORY_PRESETS.length);
  await lazy.get(FACTORY_PRESETS[0].id);
  assert.equal(loads, 1, 'loaded once, then kept');
  const broken = new FactoryPresetStorage(async () => [{...FACTORY_PRESETS[0], id: 'oops'}]);
  await assert.rejects(broken.list(), /must start with "factory:"/, 'the error is reported when the tab is opened, not at startup');
});

test('NAM and Cabinet entries carry no pluginUri (it depends on source vs dist mode)', () => {
  for (const preset of FACTORY_PRESETS) {
    for (const entry of rackEntries(preset.rack).filter((item) => item.kind !== 'effect')) assert.equal(entry.pluginUri, undefined, `${preset.name}: ${entry.kind}`);
  }
});

test('buttons shown for each tab: a factory preset only offers Load (no "Copy to account" bug)', async () => {
  const {presetActions} = await import('../../examples/wam/presets/presetText.js');
  assert.deepEqual(presetActions({source: 'factory', readOnly: true, signedIn: true}), ['load'], 'factory, even when signed in');
  assert.deepEqual(presetActions({source: 'factory', readOnly: true, signedIn: false}), ['load']);
  assert.deepEqual(presetActions({source: 'browser', signedIn: true}), ['load', 'rename', 'copy', 'export', 'delete']);
  assert.deepEqual(presetActions({source: 'browser', signedIn: false}), ['load', 'rename', 'export', 'delete'], 'no copy without an account');
  assert.deepEqual(presetActions({source: 'account', signedIn: true}), ['load', 'rename', 'visibility', 'export', 'delete']);
});

test('No More Tears keeps its noise gate above the level raised by the overdrive in front of it', () => {
  // La TS9 remonte les petits signaux d'environ 20 dB (mesuré) : un gate à -55 ne couperait plus rien.
  const chain = FACTORY_PRESETS.find((preset) => preset.id === 'factory:no-more-tears').rack.a.entries;
  const kinds = chain.filter((entry) => !entry.bypass).map((entry) => entry.pluginUri?.split('/')[1] || entry.kind);
  assert.deepEqual(kinds.filter((kind) => kind !== 'cabinet'), ['TS9_OverdriveFaustGenerated', 'nam', 'WAMChorusMB']);
  const values = chain.find((entry) => entry.kind === 'nam').state.parameterValues;
  assert.equal(values.noiseEnabled.value, 1);
  assert.ok(values.noise.value >= -40);
});
