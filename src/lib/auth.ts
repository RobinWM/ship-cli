import { randomBytes } from 'crypto';
import * as readline from 'readline/promises';
import { stdin as input, stdout as output } from 'process';
import inquirer from 'inquirer';
import { CliError, EXIT_CODES, getErrorMessage } from './errors';
import { saveSiteConfig } from './config';
import { normalizeSite, SITE_AUTH_URLS, SITE_BASE_URLS, SUPPORTED_SITES, SupportedSite } from './sites';
import { openBrowser } from './browser';
import { getAvailablePort, waitForCallback } from './callback-server';
import { maybeNotifyUpdate } from './update';

async function promptForSite(): Promise<SupportedSite> {
  const inq = (inquirer as unknown as { createPromptModule: () => (questions: unknown[]) => Promise<{ site: SupportedSite }> }).createPromptModule();
  const { site } = await inq([
    {
      type: 'list',
      name: 'site',
      message: 'Which site do you want to login to?',
      choices: SUPPORTED_SITES.map((value) => ({ name: value, value })),
    },
  ]);

  return site;
}

type CliRedeemResponse = {
  status?: unknown;
  token?: unknown;
  message?: unknown;
};

async function promptForManualCallback(expectedSite: SupportedSite, expectedState: string): Promise<{ code: string; site: SupportedSite }> {
  const rl = readline.createInterface({ input, output });

  try {
    while (true) {
      const callbackInput = await rl.question('\nPaste the localhost callback URL after login (required):\n');
      const trimmed = callbackInput.trim();

      if (!trimmed) {
        console.error('Callback URL is required. Paste the full localhost callback URL from your browser.');
        continue;
      }

      try {
        const callbackUrl = new URL(trimmed);
        const code = callbackUrl.searchParams.get('code');
        const site = normalizeSite(callbackUrl.searchParams.get('site') || expectedSite);
        const state = callbackUrl.searchParams.get('state');
        const error = callbackUrl.searchParams.get('error');

        if (state !== expectedState) {
          throw new CliError('Login failed: invalid callback state.', EXIT_CODES.AUTH_ERROR);
        }

        if (site !== expectedSite) {
          throw new CliError('Login failed: callback site mismatch.', EXIT_CODES.AUTH_ERROR);
        }

        if (error) {
          throw new CliError(error, EXIT_CODES.AUTH_ERROR);
        }

        if (!code) {
          throw new CliError('Login failed: missing authorization code in callback URL.', EXIT_CODES.AUTH_ERROR);
        }

        return { code, site };
      } catch (error) {
        if (error instanceof CliError) {
          throw error;
        }

        console.error(`Invalid callback URL: ${getErrorMessage(error)}`);
      }
    }
  } finally {
    rl.close();
  }
}

async function redeemAuthCode(site: SupportedSite, code: string): Promise<string> {
  const redeemUrl = new URL('/api/cli/redeem', SITE_BASE_URLS[site]);

  let response: Response;
  try {
    response = await fetch(redeemUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ code }),
    });
  } catch (error) {
    throw new CliError(`Login failed: ${getErrorMessage(error)}`, EXIT_CODES.NETWORK_ERROR);
  }

  let data: CliRedeemResponse | null = null;
  try {
    data = (await response.json()) as CliRedeemResponse;
  } catch {
    data = null;
  }

  if (!response.ok) {
    const message = typeof data?.message === 'string' ? data.message : `code redemption failed with status ${response.status}`;
    throw new CliError(
      `Login failed: ${message}`,
      response.status === 401 || response.status === 403 ? EXIT_CODES.AUTH_ERROR : EXIT_CODES.API_ERROR,
    );
  }

  if (data?.status !== 'success' || typeof data.token !== 'string' || !data.token) {
    throw new CliError('Login failed: invalid token response from site.', EXIT_CODES.API_ERROR);
  }

  return data.token;
}

export async function login(cliVersion: string, options: { site?: string }) {
  await maybeNotifyUpdate(cliVersion);

  const site = options.site
    ? normalizeSite(options.site)
    : await promptForSite();

  const port = await getAvailablePort(38492);
  const callbackUrl = `http://localhost:${port}/callback`;
  const state = randomBytes(24).toString('hex');
  const callbackWithState = `${callbackUrl}?state=${encodeURIComponent(state)}`;
  const authUrl = `${SITE_AUTH_URLS[site]}?callback=${encodeURIComponent(callbackWithState)}&site=${encodeURIComponent(site)}`;

  console.log(`\n🔐 Opening browser to login to ${site}...`);
  console.log(`   Waiting for callback on localhost:${port}\n`);

  const runtimePlatform = process.env.TEST_SUBMIT_DIR_PLATFORM || process.platform;
  const shouldOpenBrowser = runtimePlatform !== 'linux';
  let browserOpened = false;

  if (shouldOpenBrowser) {
    try {
      openBrowser(authUrl);
      browserOpened = true;
    } catch {
      console.error(`\n❌ Failed to open browser automatically.`);
      console.error(`Open this URL manually:`);
      console.error(authUrl);
      console.error(`\nAfter login, copy the final localhost callback URL from your browser and paste it here.`);
    }
  } else {
    console.log(`Open this URL manually:`);
    console.log(authUrl);
    console.log(`\nAfter login, copy the final localhost callback URL from your browser and paste it here.`);
  }

  try {
    const result = browserOpened
      ? await waitForCallback(port, site, state)
      : await promptForManualCallback(site, state);
    const token = await redeemAuthCode(site, result.code);
    await saveSiteConfig(site, token);
    console.log(`\n✅ Login successful`);
  } catch (error: unknown) {
    console.error(`\n❌ Login failed: ${getErrorMessage(error)}`);
    process.exit(error instanceof CliError ? error.exitCode : EXIT_CODES.AUTH_ERROR);
  }
}
