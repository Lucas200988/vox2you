import { describe, expect, it } from 'vitest'
import { dropRepeatedOpener, replyTarget, styleHint } from './style.js'

const msg = (direction: 'inbound' | 'outbound', text: string, authorType?: string) => ({
  id: text,
  direction,
  authorType: authorType ?? (direction === 'inbound' ? 'contact' : 'agent'),
  text,
  createdAt: new Date(),
})

// how the agent opened its messages in the reported conversation
const said = [
  msg(
    'outbound',
    'Entendi, Ana! Reunião de equipe pede clareza.\n\nO colaborador é uma pessoa só?',
  ),
  msg('inbound', 'Vai depender do orçamento'),
  msg(
    'outbound',
    'Entendo, Ana, e obrigado pela sinceridade. Orçamento é um ponto importante mesmo.',
  ),
  msg('inbound', 'sim'),
  msg('outbound', 'Que bom, Ana! São 4 meses de curso. Então vou te mostrar o caminho.'),
  msg('outbound', 'Agradeço a confiança. Está dentro do seu ticket de investimento?', 'user'),
  msg('inbound', 'Não'),
]

describe('a reply that reads like a person on WhatsApp', () => {
  it('drops an opening sentence the agent already used', () => {
    const rest = 'O seu "não" é tão bem-vindo quanto o "sim", e eu prefiro saber agora.'
    expect(dropRepeatedOpener(`Obrigado pela sinceridade, Ana. ${rest}`, said, 'Ana')).toBe(rest)
    expect(
      dropRepeatedOpener('Que bom! então me conta o que você quer resolver primeiro?', said, 'Ana'),
    ).toBe('Então me conta o que você quer resolver primeiro?')
  })

  it('keeps an opening that is new, or that only a consultant used', () => {
    const fresh = 'Faz sentido. Qual faixa de investimento você tem em mente, no total ou por mês?'
    expect(dropRepeatedOpener(fresh, said, 'Ana')).toBe(fresh)
    const consultant =
      'Agradeço a confiança. Me conta o que você quer resolver primeiro, por favor?'
    expect(dropRepeatedOpener(consultant, said, 'Ana')).toBe(consultant)
  })

  it('keeps content: a figure, a question, a yes, or a reply with nothing else in it', () => {
    const figure = 'São 4 meses de curso. Posso te mostrar as turmas que estão abertas agora?'
    expect(dropRepeatedOpener(figure, said, 'Ana')).toBe(figure)
    const short = 'Que bom, Ana! Vamos lá?'
    expect(dropRepeatedOpener(short, said, 'Ana')).toBe(short)
    const yes = [...said, msg('outbound', 'Sim. Temos turma à noite, toda terça.')]
    const again = 'Sim. A turma da noite é às terças, e ainda tem vaga para você começar.'
    expect(dropRepeatedOpener(again, yes, 'Ana')).toBe(again)
    const single = 'Obrigado pela sinceridade, Ana.'
    expect(dropRepeatedOpener(single, said, 'Ana')).toBe(single)
  })

  it('aims an ordinary message well below the configured maximum', () => {
    expect(replyTarget(600)).toBe(240)
    expect(replyTarget(200)).toBe(200)
  })

  it('asks for the shortest reply that does the job, and for no tip nobody requested', () => {
    const hint = styleHint({ recent: [], firstName: null, target: 240, max: 600, closer: false })
    expect(hint).toContain('Quanto mais curto, melhor')
    expect(hint).toContain('Escute mais do que fala')
    expect(hint).toContain('nada de dica de oratória, exercício ou conselho que a pessoa não pediu')
    expect(hint).toContain('Só quando ela pedir uma dica')
  })

  it('tells the model the length, the openings it already used and to rest the name', () => {
    const hint = styleHint({ recent: said, firstName: 'Ana', target: 280, max: 600, closer: true })
    expect(hint).toContain('até 280 caracteres')
    expect(hint).toContain('até 600 caracteres')
    expect(hint).toContain('"Entendi, Ana!"')
    expect(hint).toContain('"Entendo, Ana, e obrigado pela sinceridade."')
    expect(hint).toContain('"Que bom, Ana!"')
    expect(hint).not.toContain('Agradeço a confiança')
    expect(hint).toContain('nesta, não use')
  })

  it('has no price message to make room for in SDR mode, and no opening to list at the start', () => {
    const hint = styleHint({ recent: [], firstName: null, target: 280, max: 600, closer: false })
    expect(hint).toContain('até 280 caracteres')
    expect(hint).not.toContain('investimento')
    expect(hint).not.toContain('começaram assim')
    expect(hint).not.toContain('nome da pessoa')
    expect(hint).not.toContain('modalidades')
  })

  it('makes room for the reply that presents the courses side by side', () => {
    const hint = styleHint({
      recent: [],
      firstName: null,
      target: 280,
      max: 600,
      closer: false,
      longer: 1000,
    })
    expect(hint).toContain('Exceção nesta mensagem')
    expect(hint).toContain('até 1000 caracteres')
  })

  it('asks for the next question in every turn, except once the visit is booked', () => {
    const base = { recent: [], firstName: null, target: 280, max: 600, closer: false }
    expect(styleHint(base)).toContain('responda o que a pessoa disse e faça a próxima pergunta.')
    const settled = styleHint({ ...base, settled: true })
    expect(settled).toContain('responda o que a pessoa disse.')
    expect(settled).not.toContain('faça a próxima pergunta')
  })
})
