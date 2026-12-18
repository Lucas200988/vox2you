import { timingSafeEqual } from 'node:crypto'
import type { FastifyPluginAsync } from 'fastify'
import { applyChannelConnection, type InboundJob } from '@vox/core'
import {
  EVOLUTION_WEBHOOK_HEADER,
  parseEvolutionConnection,
  parseEvolutionMessages,
} from '@vox/providers'

/**
 * Webhook of the Evolution API gateway (WhatsApp linked by QR code). Called only by the gateway
 * container on the internal Docker network — Caddy refuses /webhooks/evolution from the internet —
 * and authenticated by the shared EVOLUTION_WEBHOOK_TOKEN header set when the instance is created.
 *
 * messages.* → same inbound queue as the Meta webhook; connection.update → channel status.
 */
export const evolutionWebhookRoutes: FastifyPluginAsync = async (app) => {
  app.post(
    '/evolution',
    {
      schema: { tags: ['webhooks'], security: [] },
      config: { rateLimit: { max: 1200, timeWindow: '1 minute' } },
    },
    async (req, reply) => {
      const expected = app.ctx.config.EVOLUTION_WEBHOOK_TOKEN
      const given = req.headers[EVOLUTION_WEBHOOK_HEADER]
      if (!expected || typeof given !== 'string' || !safeEqual(given, expected)) {
        req.log.warn('evolution webhook with invalid token')
        return reply.status(401).send({ error: 'invalid_token' })
      }

      const connection = parseEvolutionConnection(req.body)
      if (connection) {
        const channel = await app.ctx.db.channel.findUnique({
          where: { kind_externalId: { kind: 'whatsapp', externalId: connection.instance } },
          select: { id: true, provider: true },
        })
        if (channel?.provider === 'evolution') {
          const res = await applyChannelConnection(app.ctx.db, channel.id, connection)
          if (res?.changed)
            req.log.info(
              { instance: connection.instance, status: res.status },
              'whatsapp qr connection',
            )
        }
        return reply.status(200).send({ received: 1 })
      }

      const events = parseEvolutionMessages(req.body)
      if (!events.length) return reply.status(200).send({ received: 0 })

      if (app.ctx.config.INBOUND_INLINE === '1') {
        void Promise.all(
          events.map((e) =>
            app.ctx.inbound
              .process(e)
              .catch((err) => req.log.error({ err }, 'inline inbound failed')),
          ),
        )
        return reply.status(200).send({ received: events.length, mode: 'inline' })
      }
      await Promise.all(
        events.map((event) => {
          const key =
            event.kind === 'message'
              ? `msg:${event.providerMessageId}`
              : `status:${event.providerMessageId}:${event.status}`
          const job: InboundJob = { key, event, receivedAt: new Date().toISOString() }
          return app.ctx.queues.inbound.add('inbound', job, {
            jobId: key.replace(/[^a-zA-Z0-9_.-]/g, '_'),
          })
        }),
      )
      return reply.status(200).send({ received: events.length })
    },
  )
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}
