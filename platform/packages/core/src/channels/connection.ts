import type { Db, Prisma } from '@vox/db'
import { emitEvent } from '../events/outbox.js'

/**
 * Connection lifecycle of a channel whose session can drop (WhatsApp linked by QR code):
 *   pending (QR not read yet) → active (phone linked) → disconnected (phone unlinked / session lost)
 * Only `active` channels receive messages (see InboundProcessor). Going from active to disconnected
 * emits `channel.disconnected`, which notifies the unit's managers (notifications/events.ts).
 */
export type ChannelConnectionState = 'open' | 'connecting' | 'close' | 'refused' | 'missing'

export interface ChannelConnectionUpdate {
  state: ChannelConnectionState
  /** Digits of the linked number, when open */
  phone?: string
  profileName?: string
  reasonCode?: number
}

export async function applyChannelConnection(
  db: Db,
  channelId: string,
  update: ChannelConnectionUpdate,
): Promise<{ status: string; changed: boolean } | null> {
  const channel = await db.channel.findUnique({ where: { id: channelId } })
  if (!channel) return null
  const config = (channel.config as Record<string, unknown> | null) ?? {}
  const now = new Date().toISOString()

  if (update.state === 'open') {
    const phone = update.phone ?? (config['phone'] as string | undefined)
    const alreadyActive = channel.status === 'active'
    if (alreadyActive && (!update.phone || update.phone === config['phone']))
      return { status: 'active', changed: false }
    await db.channel.update({
      where: { id: channel.id },
      data: {
        status: 'active',
        name: phone ? `WhatsApp +${phone}` : channel.name,
        config: {
          ...config,
          ...(phone ? { phone } : {}),
          ...(update.profileName ? { profileName: update.profileName } : {}),
          connectedAt: alreadyActive ? (config['connectedAt'] ?? now) : now,
          disconnectedAt: null,
        } as Prisma.InputJsonValue,
      },
    })
    return { status: 'active', changed: true }
  }

  if (update.state === 'connecting') return { status: channel.status, changed: false }

  // close / refused / missing: the phone is no longer linked
  if (channel.status !== 'active') return { status: channel.status, changed: false }
  await db.$transaction(async (tx) => {
    await tx.channel.update({
      where: { id: channel.id },
      data: {
        status: 'disconnected',
        config: {
          ...config,
          disconnectedAt: now,
          ...(update.reasonCode !== undefined ? { disconnectReason: update.reasonCode } : {}),
        } as Prisma.InputJsonValue,
      },
    })
    await emitEvent(tx, {
      type: 'channel.disconnected',
      tenantId: channel.tenantId,
      unitId: channel.unitId,
      aggregateType: 'channel',
      aggregateId: channel.id,
      payload: {
        name: channel.name,
        provider: channel.provider,
        phone: config['phone'] ?? null,
        reasonCode: update.reasonCode ?? null,
      },
      actor: 'system',
    })
  })
  return { status: 'disconnected', changed: true }
}
