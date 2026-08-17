import type { Page } from '@stablyai/playwright-test'
import { REMOTE_RPC_MAX_CONTENT_BYTES } from '../../src/shared/remote-rpc-content-budget'
import { expect, test } from './helpers/orca-app'
import { launchHeadlessPairedRuntimeHost } from './helpers/headless-paired-runtime-host'
import {
  createRuntimeDesktopPairingOffer,
  launchPairedElectronClient,
  type PairedElectronClient
} from './helpers/paired-electron-client'
import { createPairedQuickOpenLargeTreeFixture } from './helpers/paired-quick-open-large-tree-fixture'
import { waitForSessionReady } from './helpers/store'

async function activateWorktree(page: Page, repoPath: string, timeout = 60_000): Promise<string> {
  await expect
    .poll(
      () =>
        page.evaluate(
          (targetPath) =>
            window.__store
              ?.getState()
              .allWorktrees()
              .find((worktree) => {
                const normalize = (value: string): string =>
                  value.startsWith('/private/var/') ? value.slice('/private'.length) : value
                return normalize(worktree.path) === normalize(targetPath)
              })?.id ?? null,
          repoPath
        ),
      { timeout, message: 'paired client never received the large-tree worktree' }
    )
    .not.toBeNull()
  return page.evaluate((targetPath) => {
    const state = window.__store?.getState()
    const worktree = state?.allWorktrees().find((entry) => {
      const normalize = (value: string): string =>
        value.startsWith('/private/var/') ? value.slice('/private'.length) : value
      return normalize(entry.path) === normalize(targetPath)
    })
    if (!state || !worktree) {
      throw new Error('large-tree worktree is unavailable')
    }
    state.setActiveRepo(worktree.repoId)
    state.setActiveWorktree(worktree.id)
    return worktree.id
  }, repoPath)
}

async function openQuickOpen(page: Page): Promise<void> {
  await page.evaluate(() => window.__store?.getState().openModal('quick-open'))
  await expect(page.getByRole('dialog', { name: 'Go to file' })).toBeVisible()
}

async function expectQuickOpenAndRuntimeHealthy(
  client: PairedElectronClient,
  worktreeId: string
): Promise<void> {
  const dialog = client.page.getByRole('dialog', { name: 'Go to file' })
  await expect(dialog.getByText('Loading files...')).toHaveCount(0, { timeout: 60_000 })
  await expect(dialog).not.toContainText('Outbound reply buffer overflow')
  await expect(dialog).not.toContainText('Remote Orca runtime closed the connection')
  await expect(dialog.getByRole('option')).not.toHaveCount(0)

  const response = await client.page.evaluate(
    async ({ environmentId }) =>
      window.api.runtimeEnvironments.call({
        selector: environmentId,
        method: 'worktree.list',
        params: { limit: 10_000 }
      }),
    { environmentId: client.environmentId }
  )
  expect(response.ok).toBe(true)
  if (response.ok) {
    expect(response.result.worktrees.some((worktree) => worktree.id === worktreeId)).toBe(true)
  }

  const listingOracle = await client.page.evaluate(
    async ({ environmentId, worktreeId }) => {
      const response = await window.api.runtimeEnvironments.call({
        selector: environmentId,
        method: 'files.listAll',
        params: { worktree: `id:${worktreeId}` }
      })
      if (!response.ok) {
        throw new Error(`files.listAll oracle failed: ${JSON.stringify(response)}`)
      }
      const serialized = JSON.stringify(response.result)
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(serialized))
      return {
        count: response.result.length,
        byteLength: new TextEncoder().encode(serialized).byteLength,
        sha256: Array.from(new Uint8Array(digest), (byte) =>
          byte.toString(16).padStart(2, '0')
        ).join('')
      }
    },
    { environmentId: client.environmentId, worktreeId }
  )
  const repeatedOracle = await client.page.evaluate(
    async ({ environmentId, worktreeId }) => {
      const response = await window.api.runtimeEnvironments.call({
        selector: environmentId,
        method: 'files.listAll',
        params: { worktree: `id:${worktreeId}` }
      })
      if (!response.ok) {
        throw new Error(`repeated files.listAll oracle failed: ${JSON.stringify(response)}`)
      }
      const serialized = JSON.stringify(response.result)
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(serialized))
      return {
        count: response.result.length,
        byteLength: new TextEncoder().encode(serialized).byteLength,
        sha256: Array.from(new Uint8Array(digest), (byte) =>
          byte.toString(16).padStart(2, '0')
        ).join('')
      }
    },
    { environmentId: client.environmentId, worktreeId }
  )
  console.log(
    `[STA-4354] bounded listing oracle=${JSON.stringify(listingOracle)} repeated=${JSON.stringify(repeatedOracle)}`
  )
  expect(listingOracle).toEqual(repeatedOracle)
  expect(listingOracle.byteLength).toBeLessThanOrEqual(REMOTE_RPC_MAX_CONTENT_BYTES)
}

test('keeps a headed paired runtime connected after Quick Open lists the reported large tree @headful', async ({
  orcaPage
}, testInfo) => {
  test.setTimeout(240_000)
  const fixture = createPairedQuickOpenLargeTreeFixture()
  let client: PairedElectronClient | null = null
  try {
    await waitForSessionReady(orcaPage)
    await orcaPage.evaluate(async (repoPath) => {
      const store = window.__store
      if (!store || !(await store.getState().addRepoPath(repoPath))) {
        throw new Error('headed host could not add the large-tree repo')
      }
    }, fixture.root)
    client = await launchPairedElectronClient(
      await createRuntimeDesktopPairingOffer(orcaPage),
      testInfo,
      'STA-4354 headed host'
    )
    const worktreeId = await activateWorktree(client.page, fixture.root)
    await openQuickOpen(client.page)
    await expectQuickOpenAndRuntimeHealthy(client, worktreeId)
  } finally {
    await client?.dispose()
    fixture.dispose()
  }
})

test('keeps a headless paired runtime connected after the byte-identical Quick Open request', async (// oxlint-disable-next-line no-empty-pattern -- Playwright requires fixture destructuring.
{}, testInfo) => {
  test.setTimeout(240_000)
  const fixture = createPairedQuickOpenLargeTreeFixture()
  const host = await launchHeadlessPairedRuntimeHost()
  let client: PairedElectronClient | null = null
  try {
    const added = await host.client.call<{ repo: { id: string } }>('repo.add', {
      path: fixture.root,
      kind: 'git'
    })
    await host.client.call('repo.update', {
      repo: `id:${added.result.repo.id}`,
      updates: { externalWorktreeVisibility: 'show' }
    })
    client = await launchPairedElectronClient(host.offer, testInfo, 'STA-4354 headless host')
    const worktreeId = await activateWorktree(client.page, fixture.root, 180_000)
    await openQuickOpen(client.page)
    await expectQuickOpenAndRuntimeHealthy(client, worktreeId)
  } finally {
    await client?.dispose()
    await host.dispose()
    fixture.dispose()
  }
})
