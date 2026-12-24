import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AppointmentService, saveUnitClosedDates, systemContext } from '@vox/core'
import { addDays, formatInZone } from '@vox/shared'
import { inbound, randomPhone, RUN, setSalesMode, setupTestEnv, type TestEnv } from './helpers.js'

/**
 * The agent sees the whole calendar of the next two weeks, not only the nearest times: the day the
 * person asks for is offered and booked like any other, a day the unit is closed is never offered,
 * and a reply that promises to come back with an answer leaves a task for the team.
 */
describe.skipIf(!RUN)('agenda: any open day can be offered and booked', () => {
  let env: TestEnv
  /** The seeded unit's timezone */
  const tz = 'America/Cuiaba'

  const say = (reply: string, actions: unknown[] = []) =>
    env.llm.enqueue({ reply, actions, usedSources: [], confidence: 0.9 }, 'generate')
  /** Everything the model was given for the latest reply */
  const lastPrompt = () => {
    const call = env.llm.calls.filter((c) => c.task === 'generate').at(-1)!
    return [
      call.systemPrefix ?? '',
      call.system ?? '',
      ...call.messages.map((m) => m.content),
    ].join('\n')
  }
  const dayOf = (date: Date) => formatInZone(date, tz, 'yyyy-MM-dd')
  /** Every free time of the next two weeks, as the agent gets them */
  const agenda = () =>
    new AppointmentService(env.db, env.providers.calendar).getAvailableSlots(
      systemContext(env.seed.tenantId),
      env.seed.unitId,
      { to: addDays(new Date(), 14), limit: 1500 },
    )
  const openDays = async () => [...new Set((await agenda()).map((s) => dayOf(s.start)))]

  beforeAll(async () => {
    env = await setupTestEnv()
    await setSalesMode(env, 'sdr')
  })
  afterAll(async () => {
    await env?.db.$disconnect()
  })

  it('offers the day the person asked for and books a time of it that was not in the short list', async () => {
    const phone = randomPhone()
    const days = await openDays()
    // well past the nearest times, which all fall on the first open day
    const target = days[6]!
    expect(target).toBeTruthy()
    const wanted = (await agenda()).find(
      (s) => dayOf(s.start) === target && formatInZone(s.start, tz, 'HH:mm') === '15:20',
    )!
    expect(wanted).toBeTruthy()

    say('Claro! Qual horário fica melhor pra você nesse dia?')
    const asked = await inbound(
      env,
      phone,
      `Quero visitar a escola pra conhecer, pode ser dia ${formatInZone(wanted.start, tz, 'dd/MM')}?`,
    )
    expect(asked.run?.decision).toBe('reply')
    const prompt = lastPrompt()
    expect(prompt).toContain('Horários disponíveis (ofereça primeiro estes')
    // the times offered first cover the day asked for and other days, each with its exact iso
    const offered = [...prompt.matchAll(/\(iso: ([^)]+)\)/g)].map((m) => dayOf(new Date(m[1]!)))
    expect(offered).toContain(target)
    expect(new Set(offered).size).toBeGreaterThan(1)
    expect(offered.length).toBeLessThanOrEqual(10)
    // and every open day of the window is on the map, so any of its times can be booked
    expect(prompt).toContain('Agenda completa, dia a dia')
    for (const day of days) expect(prompt, day).toContain(`(${day}): `)
    expect(prompt).toContain('nunca diga que vai confirmar o horário com a equipe')

    // a time of that day that was not among the ones offered first, written with the day's offset
    say('Combinado, te espero!', [
      {
        type: 'book_appointment',
        isoStart: formatInZone(wanted.start, tz, "yyyy-MM-dd'T'HH:mm:ssZZ"),
        kind: 'visit',
      },
    ])
    const booked = await inbound(env, phone, 'pode ser às 15:20')
    expect(booked.run?.decision).toBe('reply')
    const appointments = await env.db.appointment.findMany({ where: { leadId: booked.leadId } })
    expect(appointments.length).toBe(1)
    expect(appointments[0]!.startsAt.getTime()).toBe(wanted.start.getTime())
    expect(booked.run?.reply).toMatch(/Agendamento confirmado/)
  })

  it('offers nothing on a day the unit is closed and does not book there', async () => {
    const phone = randomPhone()
    const closedDay = (await openDays())[2]!
    const lost = (await agenda()).find((s) => dayOf(s.start) === closedDay)!
    await saveUnitClosedDates(env.db, env.seed.tenantId, env.seed.unitId, [
      { from: closedDay, to: closedDay, label: 'Feriado de teste' },
    ])
    try {
      expect(await openDays()).not.toContain(closedDay)

      say('Nesse dia a unidade não abre. Posso te oferecer o dia seguinte?')
      await inbound(
        env,
        phone,
        `Quero visitar a escola pra conhecer, pode ser dia ${formatInZone(lost.start, tz, 'dd/MM')}?`,
      )
      const prompt = lastPrompt()
      expect(prompt).toContain('Dias sem atendimento: ')
      expect(prompt).toContain('(Feriado de teste)')
      expect(prompt).toContain('sem horário livre na agenda')
      expect(prompt).not.toContain(`(${closedDay}): `)
      const offered = [...prompt.matchAll(/\(iso: ([^)]+)\)/g)].map((m) => dayOf(new Date(m[1]!)))
      expect(offered.length).toBeGreaterThan(0)
      expect(offered).not.toContain(closedDay)

      // whatever the model answers, a visit on that day is not booked
      say('Combinado, te espero!', [
        { type: 'book_appointment', isoStart: lost.start.toISOString(), kind: 'visit' },
      ])
      const tried = await inbound(env, phone, 'pode marcar nesse dia mesmo')
      expect(await env.db.appointment.count({ where: { leadId: tried.leadId } })).toBe(0)
      expect(tried.run?.validation?.issues.some((i) => i.code === 'invalid_slot')).toBe(true)
    } finally {
      await saveUnitClosedDates(env.db, env.seed.tenantId, env.seed.unitId, [])
    }
    expect(await openDays()).toContain(closedDay)
  })

  it('opens a task for the team when the reply promises to come back with an answer', async () => {
    const phone = randomPhone()
    say('Vou confirmar esse horário com a equipe e te retorno por aqui.')
    const res = await inbound(env, phone, 'Quero visitar a escola pra conhecer no domingo cedo')
    expect(res.run?.decision).toBe('reply')
    expect(res.run?.validation?.issues.some((i) => i.code === 'return_promised')).toBe(true)
    const tasks = await env.db.task.findMany({ where: { leadId: res.leadId } })
    expect(tasks.map((t) => t.title)).toContain(
      'A IA prometeu retorno ao lead: ler a conversa e responder',
    )

    // an ordinary reply leaves no such task
    const other = randomPhone()
    say('Que bom! Qual horário fica melhor pra você conhecer a escola?')
    const plain = await inbound(env, other, 'Quero visitar a escola pra conhecer')
    const none = await env.db.task.findMany({ where: { leadId: plain.leadId } })
    expect(none.map((t) => t.title)).not.toContain(
      'A IA prometeu retorno ao lead: ler a conversa e responder',
    )
  })
})
