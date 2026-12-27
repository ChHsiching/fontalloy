// ADR-0009. Launch the extracted Tauri bundle twice on an isolated Linux
// display. The second profile has never seen either of the original picks.
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { cleanupWdioSession, startWdioSession } from "@wdio/tauri-service";

const [app, fonts, output] = process.argv.slice(2).map(path => resolve(path));
const english = join(fonts, "JetBrainsMonoNerdFont-Regular.ttf");
const chinese = join(fonts, "MapleMonoCN-Regular.ttf");
await Promise.all([app, english, chinese].map(path => access(path)));
await mkdir(output, { recursive: true });

const wait = { timeout: 30_000, interval: 250 };
const probes = ["U+0052", "U+0030", "U+0067", "U+4E2D", "U+6587", "U+4E16", "U+754C"];

async function launch(profile) {
  await mkdir(join(profile, "Downloads"));
  await mkdir(join(profile, "tmp"));
  await writeFile(join(profile, "user-dirs.dirs"), 'XDG_DOWNLOAD_DIR="$HOME/Downloads"\n');
  return startWdioSession({
    browserName: "tauri",
    "tauri:options": { application: app },
    "wdio:tauriServiceOptions": {
      driverProvider: "external",
      autoInstallTauriDriver: false,
      env: {
        HOME: profile,
        TMPDIR: join(profile, "tmp"),
        XDG_CONFIG_HOME: profile,
        XDG_CACHE_HOME: join(profile, "cache"),
        XDG_DATA_HOME: join(profile, "share"),
        FONTALLOY_DATA_DIR: join(profile, "data"),
      },
    },
  }, { connectionRetryTimeout: 120_000 });
}

async function pick(browser, role, path) {
  const header = browser.$('[data-role="picker-' + role + '"] .kit-hd');
  await header.waitForClickable(wait);
  await header.click();
  const field = browser.$('[data-picker-popup="' + role + '"] [data-role="font-path"]');
  await field.waitForDisplayed(wait);
  await field.setValue(path);
  await field.addValue("\uE007");
  await field.waitForDisplayed({ ...wait, reverse: true });
}

async function inspect(browser, alone) {
  await browser.$(".kit-modebar button[data-value='scene']").click();
  // A loaded original donor alone is insufficient. The paired terminal
  // needs the generated face with the same raster settings as the output.
  await browser.waitUntil(() => browser.execute((codes, alone) => {
    const clean = family => family.replace(/["']/g, "");
    return codes.every(cp => {
      const el = document.querySelector('.kit-term span[data-cp="' + cp + '"]');
      if (!el?.getBoundingClientRect().width) return false;
      const latin = cp.startsWith("U+00");
      const expected = alone ? "ChHsich" : latin ? "JetBrainsMono Nerd Font" : "Maple Mono NF CN Preview ";
      const family = clean(getComputedStyle(el).fontFamily.split(",")[0]);
      return el.dataset.winner === (latin && !alone ? "base" : "donor-0")
        && family.startsWith(expected)
        && Array.from(document.fonts).some(face => clean(face.family) === family
          && face.status === "loaded" && face.weight === "400" && face.style === "normal");
    });
  }, probes, alone), { ...wait, timeoutMsg: "The expected terminal faces did not load" });
  await browser.waitUntil(() => browser.execute(() => !document.querySelector(".kit-msg-close")), wait);

  return browser.execute(codes => {
    const terminal = document.querySelector(".kit-term").getBoundingClientRect();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 96;
    const ctx = canvas.getContext("2d");
    const blank = canvas.toDataURL();
    return codes.map(cp => {
      const el = document.querySelector('.kit-term span[data-cp="' + cp + '"]');
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const pixels = [13, 13.5, 44, 76].map(size => {
        ctx.clearRect(0, 0, 96, 96);
        ctx.font = style.fontStyle + " " + style.fontWeight + " " + size + "px " + style.fontFamily;
        ctx.fillText(el.textContent, 4, 76);
        const image = canvas.toDataURL();
        if (image === blank) throw Error(cp + " has no ink");
        return image;
      });
      return {
        cp, x: rect.x - terminal.x, y: rect.y - terminal.y, width: rect.width, height: rect.height,
        weight: style.fontWeight, size: style.fontSize, style: style.fontStyle,
        family: style.fontFamily, pixels,
      };
    });
  }, probes);
}

async function closeWindow(browser, profile) {
  const tmp = join(profile, "tmp");
  const active = await readdir(tmp);
  assert.ok(active.some(name => name.startsWith("_MEI")), "No frozen service in this profile");
  assert.ok(active.some(name => name.startsWith("fontalloy-serve-")), "No live service workspace");
  // The last window can disappear before WebKit answers the close click.
  // In that case the service must still shut down before driver teardown.
  const close = browser.$('[data-role="win-close"]');
  await close.waitForClickable(wait);
  try {
    await close.click();
  } catch (error) {
    if (error.name !== "invalid session id" && error.name !== "no such window") throw error;
  }
  let files;
  for (let i = 0; i < 100; i++) {
    files = (await readdir(tmp)).filter(name => name.startsWith("fontalloy-") || name.startsWith("_MEI"));
    if (!files.length) return;
    await delay(100);
  }
  assert.deepEqual(files, [], "The packaged service left temporary files on exit");
}

async function exercise(profile, target, alone) {
  const browser = await launch(profile);
  const label = alone ? "standalone" : "pair";
  try {
    const choose = browser.$('[data-role="catalog-choice"] [data-choice="on-demand"]');
    await choose.waitForClickable(wait);
    await choose.click();
    await choose.waitForDisplayed({ ...wait, reverse: true });
    const build = browser.$(".topbar [data-role='synthesize']");
    const notice = browser.$(".synthesize-notice");
    if (!alone) {
      await pick(browser, "en", english);
      await build.click();
      await notice.waitForDisplayed(wait);
    }
    await pick(browser, "cjk", alone ? target : chinese);
    await notice.waitForDisplayed({ ...wait, reverse: true });
    await browser.waitUntil(async () => await build.getAttribute("aria-disabled") === String(alone), wait);
    const sample = await inspect(browser, alone);
    console.log(label, sample.map(({ pixels, ...entry }) => entry));
    await browser.saveScreenshot(join(output, label + ".png"));
    const terminal = await browser.$(".kit-term").saveScreenshot(join(output, label + "-term.png"));
    assert.ok(terminal.length > 1000, "The terminal screenshot is empty");
    if (!alone) {
      await build.click();
      const saved = browser.$("[data-build-saved-path]");
      await saved.waitForDisplayed({ timeout: 240_000 });
      assert.equal(await saved.getAttribute("title"), target);
      await access(target);
      console.log("Saved", target);
    }
    await closeWindow(browser, profile);
    return { sample, terminal };
  } catch (error) {
    await browser.saveScreenshot(join(output, label + "-failure.png")).catch(() => {});
    throw error;
  } finally {
    await cleanupWdioSession(browser);
  }
}

const first = await mkdtemp(join(output, "build-"));
const target = join(first, "Downloads", "fontalloy", "ChHsich.ttf");
const pair = await exercise(first, target, false);
const saved = await exercise(await mkdtemp(join(output, "reopen-")), target, true);
assert.equal(new Set(pair.sample.map(glyph => glyph.pixels.at(-1))).size, probes.length);
for (let i = 0; i < probes.length; i++) {
  const { family: from, pixels, ...before } = pair.sample[i];
  const { family: to, pixels: reopened, ...after } = saved.sample[i];
  assert.equal(before.weight, "400");
  assert.equal(before.style, "normal");
  assert.equal(before.size, "13px");
  assert.deepEqual(before, after);
  for (const [j, image] of pixels.entries()) {
    assert.ok(image === reopened[j], before.cp + " changed between " + from + " and " + to);
  }
}
assert.ok(pair.terminal.equals(saved.terminal), "The live terminal changed on reopen");
await writeFile(join(output, "target.txt"), target + "\n");
console.log("The packaged terminal and the isolated saved font match.");
