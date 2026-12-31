import { describe, expect, it } from 'vitest';
import { devices } from 'playwright';

import {
  benchmarkBrowserOptionsFromValues,
  parseBenchmarkBrowserOptions,
  parseBenchmarkOptions,
  resolveBenchmarkBrowser,
} from '../scripts/benchmark-browser.ts';

describe('benchmark browser configuration', () => {
  it('maps Chrome and Edge to their installed browser channels', () => {
    expect(resolveBenchmarkBrowser('chrome', undefined, devices).launchOptions).toEqual({ channel: 'chrome' });
    expect(resolveBenchmarkBrowser('edge', undefined, devices).launchOptions).toEqual({ channel: 'msedge' });
    expect(resolveBenchmarkBrowser('chromium', undefined, devices).launchOptions).toEqual({});
  });

  it('records the complete Pixel 7 identity in the browser report', () => {
    const resolved = resolveBenchmarkBrowser('edge', 'Pixel 7', devices);

    // The Chrome build inside Playwright's Pixel 7 user agent moves with the
    // browser bundle, so it is read from the descriptor instead of repeated
    // here. Pinned literally, this gate failed on the Playwright bump rather
    // than on a regression. The identity is still asserted, and every other
    // field stays literal, so a resolver reporting a different device is caught.
    const pixel7 = devices['Pixel 7'];
    if (!pixel7) throw new Error('Playwright no longer ships a Pixel 7 device profile');
    const userAgent = pixel7.userAgent;
    expect(userAgent).toMatch(/^Mozilla\/5\.0 \(Linux; Android \d+; Pixel 7\) .*Chrome\/[\d.]+ Mobile Safari\//);

    expect(resolved.launchOptions).toEqual({ channel: 'msedge' });
    expect(resolved.contextOptions).toEqual({
      userAgent,
      viewport: { width: 412, height: 839 },
      screen: { width: 412, height: 915 },
      deviceScaleFactor: 2.625,
      isMobile: true,
      hasTouch: true,
    });
    expect(resolved.report).toEqual({
      channel: 'edge',
      device: 'Pixel 7',
      userAgent,
      viewport: { width: 412, height: 839 },
      screen: { width: 412, height: 915 },
      deviceScaleFactor: 2.625,
      isMobile: true,
      hasTouch: true,
    });
  });

  it('keeps the desktop viewport when no device profile is requested', () => {
    const resolved = resolveBenchmarkBrowser('chromium', undefined, devices);

    expect(resolved.launchOptions).toEqual({});
    expect(resolved.contextOptions).toEqual({ viewport: { width: 1280, height: 800 } });
    expect(resolved.report.device).toBeNull();
  });

  it.each([
    ['Not a device', /unknown Playwright device/],
    ['iPhone 15', /not chromium/],
  ])('rejects the device profile %s', (device, expected) => {
    expect(() => resolveBenchmarkBrowser('edge', device, devices)).toThrow(expected);
  });

  it.each([
    [[], { browser: 'chromium', device: undefined }],
    [['--browser', 'edge', '--device', 'Pixel 7'], { browser: 'edge', device: 'Pixel 7' }],
  ])('parses %j', (argv, expected) => {
    expect(parseBenchmarkBrowserOptions(argv)).toEqual(expected);
  });

  it.each([
    [['--browser', 'safari'], /chromium, chrome, or edge/],
    [['--device'], /--device needs a value/],
    [['--devcie', 'Pixel 7'], /unknown option: --devcie/],
    [['Pixel 7'], /unexpected argument: Pixel 7/],
    [['--browser', 'edge', '--browser', 'chrome'], /duplicate option: --browser/],
    [['--browser=edge'], /unsupported option spelling/],
  ])('refuses %j', (argv, expected) => {
    expect(() => parseBenchmarkBrowserOptions(argv)).toThrow(expected);
  });

  it('supports one strict parse for a runner-specific complete option set', () => {
    const values = parseBenchmarkOptions(
      ['--sizes', '100', '--browser', 'edge', '--device', 'Pixel 7', '--out', 'report.json'],
      ['sizes', 'topologies', 'samples', 'throttle', 'cli', 'seed', 'browser', 'device', 'out'],
    );

    expect(values).toEqual(
      new Map([
        ['sizes', '100'],
        ['browser', 'edge'],
        ['device', 'Pixel 7'],
        ['out', 'report.json'],
      ]),
    );
    expect(benchmarkBrowserOptionsFromValues(values)).toEqual({ browser: 'edge', device: 'Pixel 7' });
  });
});
