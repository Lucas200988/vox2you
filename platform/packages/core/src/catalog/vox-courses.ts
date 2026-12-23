import type { Db } from '@vox/db'
import type { TenantContext } from '../tenant/context.js'

/**
 * What each VOX course is, as the network's own decks describe it (institucional 2025, Academy 3.1,
 * Master 3.0, Intensivox, In Company, pós, Vox Time). This is what a seller needs to present a
 * course; it carries NO price, offer or class, which no deck has and which each unit registers.
 *
 * Course loads are written out ("16 horas"), never "16h": the guardrails read "16h" as a clock time.
 */
export interface VoxCourse {
  slug: string
  name: string
  category: string
  modality: string | null
  audience: 'b2c' | 'b2b' | 'both'
  shortDescription: string
  /** Program content: modules and classes */
  description: string
  durationText: string
  /** What is included and how it runs */
  format: string
  personas: string[]
  painsSolved: string[]
  benefits: string[]
  salesArguments: string[]
}

export const VOX_COURSES: VoxCourse[] = [
  {
    slug: 'academy',
    name: 'Academy',
    category: 'course',
    modality: 'in_person',
    audience: 'b2c',
    shortDescription:
      'O curso de oratória mais completo da VOX: 90 horas para falar em público com clareza, convicção, persuasão e encantamento.',
    description:
      'Três módulos, cada um encerrado com um Speech Vox (o "Dia de jogo"). Módulo 1: naturalidade e controle de ansiedade; gestos e expressões faciais; contato visual; modulação de voz, dicção e fluência; flexibilidade comportamental e criatividade; analogias; convicção nas palavras e Efeito Sarick; o poder do Punch; memorização. Módulo 2: quem é você?; ilustrações; rótulos e reuniões de impacto; gravação de vídeos para internet; PNL e rapport; ouvir na essência; recursos visuais; partes do discurso; persuasão e argumentação convincente. Módulo 3: autoestima e ancoragem; gatilhos mentais; leitura em público; storytelling; percepção sensorial; conduzir apresentações; níveis neurológicos; fatores que impedem a alta performance.',
    durationText: '30 aulas de 3 horas, 1 por semana, cerca de 7 meses (90 horas)',
    format:
      'Presencial e 100% prático: dinâmicas no palco em todas as aulas, 4 mentorias individuais, feedback individual ao fim de cada dinâmica, gravações das dinâmicas para autoavaliação (com autorização do aluno), material didático integrado ao aplicativo, passe livre para reassistir aulas dentro do prazo do contrato e reposição de aula.',
    personas: [
      'profissional tímido',
      'quem quer gravar vídeos para as redes sociais',
      'quem busca promoção ou cargo de liderança',
      'vendedor',
      'estudante',
    ],
    painsSolved: [
      'timidez e medo de exposição pública',
      'travar ou dar branco',
      'insegurança para gravar vídeos',
      'pouca persuasão para vender',
      'dificuldade em reuniões e apresentações',
    ],
    benefits: [
      'falar em público com clareza e convicção',
      'confiança para gravar vídeos',
      'mais persuasão para vender e liderar',
      'presença e reconhecimento na área de atuação',
    ],
    salesArguments: [
      'O curso mais completo da VOX: 90 horas, 80 técnicas e 120 dinâmicas',
      '4 mentorias individuais e feedback a cada dinâmica',
      '100% prático: o aluno sobe ao palco em todas as aulas',
      'Tem aula de gravação de vídeos para internet',
      'Passe livre e reposição de aula: perder uma aula não é perder o conteúdo',
    ],
  },
  {
    slug: 'master',
    name: 'Master',
    category: 'course',
    modality: 'in_person',
    audience: 'both',
    shortDescription:
      'Experiência imersiva e prática para o profissional que quer se destacar no mercado: comunicação clara, persuasiva e de impacto em cerca de 4 meses.',
    description:
      'Aulas: naturalidade e PNL na comunicação; linguagem não verbal e verbal; o tom certo: modulação vocal; uso correto do microfone; as partes do discurso: comunicando com clareza; a arte do punch e das analogias; o poder do storytelling; gatilhos mentais; a linguagem da conexão; convicção nas palavras. Encerra com o Gran Finale, a apresentação final do aluno.',
    durationText: '12 aulas e o Gran Finale, 1 aula de 3 horas por semana, cerca de 4 meses',
    format:
      'Presencial, 100% imersivo e prático, com 2 mentorias individuais para treinar as técnicas e preparar a apresentação final, gravações das dinâmicas no palco, material didático integrado ao aplicativo, passe livre e reposição de aula.',
    personas: ['líder ou gestor', 'vendedor', 'empreendedor', 'profissional que apresenta resultados'],
    painsSolved: [
      'apresentações sem impacto',
      'dificuldade de persuadir e vender',
      'conduzir reuniões e liderar a equipe',
      'pouco tempo para um curso longo',
    ],
    benefits: [
      'apresentar com impacto',
      'persuadir e vender mais',
      'liderar reuniões com segurança',
      'contar histórias que prendem a atenção',
    ],
    salesArguments: [
      'Pensado para as principais dores dos profissionais',
      'Cerca de 4 meses, com 1 aula por semana',
      '2 mentorias individuais e apresentação final no Gran Finale',
      'Storytelling, gatilhos mentais e punch aplicados a apresentações e vendas',
    ],
  },
  {
    slug: 'intensivox',
    name: 'Intensivox',
    category: 'immersion',
    modality: 'in_person',
    audience: 'b2c',
    shortDescription:
      'Treinamento intensivo que transforma a oratória em apenas um fim de semana.',
    description:
      'Conteúdo: aquecimento vocal; improviso; desinibição; PNL na comunicação; introdução, assunto central e conclusão do discurso; punch; fluência; preparação para discursos; contato visual; comunicação não verbal; persuasão e influência; uso correto do microfone; teste de perfil comportamental; teste de sistema representacional; rapport e espelhamento.',
    durationText: '16 horas em um fim de semana (2 aulas)',
    format:
      'Intensivo e prático, com material didático exclusivo, exercícios gravados para o aluno acompanhar os pontos de melhoria, certificado e networking.',
    personas: [
      'quem tem prazo curto',
      'profissional com pouco tempo',
      'vendedor',
      'quem tem apresentação ou entrevista marcada',
    ],
    painsSolved: [
      'mãos tremendo, voz falhando e branco ao falar em público',
      'nervosismo ao falar com pessoas importantes',
      'perder vendas por não apresentar bem',
      'apresentação ou entrevista chegando',
    ],
    benefits: [
      'destravar em um fim de semana',
      'organizar a fala com início, meio e fim',
      'mais segurança no improviso',
    ],
    salesArguments: [
      'Resultado em um fim de semana, para quem não pode esperar',
      '16 horas de prática intensiva',
      'Inclui testes de perfil comportamental e de sistema representacional',
    ],
  },
  {
    slug: 'incompany',
    name: 'In Company',
    category: 'incompany',
    modality: null,
    audience: 'b2b',
    shortDescription:
      'Treinamento de oratória personalizado para a equipe da empresa, em quatro frentes: apresentações, atendimento, liderança e vendas.',
    description:
      'Módulos: Oratória para Apresentações (naturalidade, contato visual, gestos e expressões faciais, dicção, modulação de voz, apresentação visual); Oratória para Atendimento (rapport, ouvir na essência, gatilhos mentais, memorização); Oratória para Liderança (marketing pessoal, psicologia positiva, flexibilidade comportamental, ancoragem); Oratória para Vendas (argumentação, influência e persuasão, gatilhos mentais, convicção nas palavras, fluência).',
    durationText: 'Sob medida para a empresa',
    format:
      'Curso compacto montado para a necessidade da equipe; os módulos podem ser aplicados em diferentes momentos e projetos da empresa. A proposta é feita por um consultor.',
    personas: ['empresa', 'RH', 'gestor comercial', 'líder de equipe'],
    painsSolved: [
      'time de vendas com pouca persuasão',
      'atendimento com atrito',
      'lideranças que não engajam',
      'apresentações corporativas fracas',
      'conflitos e falhas de comunicação interna',
    ],
    benefits: [
      'equipe que se comunica com clareza e segurança',
      'menos conflito e mais integração',
      'atendimento e vendas mais persuasivos',
    ],
    salesArguments: [
      'Quatro módulos para diferentes momentos e projetos da empresa',
      'Conteúdo voltado para a rotina de trabalho da equipe',
      'Proposta sob medida com um consultor',
    ],
  },
  {
    slug: 'voxtime',
    name: 'Vox Time',
    category: 'course',
    modality: 'in_person',
    audience: 'b2c',
    shortDescription:
      'Pacote de horas personalizado, dividido entre aulas particulares e aulas do Academy.',
    description:
      'O aluno monta um pacote de horas combinando aulas particulares, com foco nas suas necessidades, e aulas do Academy em turma.',
    durationText: 'Pacote de horas sob medida',
    format: 'Aulas particulares e aulas em turma do Academy.',
    personas: ['quem quer atenção individual', 'profissional com agenda irregular'],
    painsSolved: ['necessidade específica e pontual', 'agenda que não encaixa em turma fixa'],
    benefits: ['plano feito para a sua necessidade', 'flexibilidade de horário'],
    salesArguments: [
      'Une a atenção da aula particular com a prática em turma',
      'Horas organizadas de acordo com a rotina do aluno',
    ],
  },
  {
    slug: 'pos',
    name: 'Pós (Especialização em Oratória)',
    category: 'course',
    modality: 'in_person',
    audience: 'b2c',
    shortDescription:
      'Especialização para quem já fez um curso da VOX e quer continuar evoluindo em oratória avançada, redes sociais, vendas, liderança e palestras.',
    description:
      'Aulas: as versões de um orador (advogado, pastor, político e cientista); analogias de impacto; oratória com dados; a essência do debate e dia de apresentação; redes sociais: o que um orador precisa fazer para se destacar; discurso de vendas com copywriting; vendas com storytelling; discursos de vendas padronizados; liderança transformacional; liderança baseada nas leis de desempenho; a mágica das apresentações; como viver de palestras; podcast: qual a sua mensagem?',
    durationText: '14 aulas',
    format:
      'Continuidade para alunos, com 2 mentorias individuais para organizar o trabalho de conclusão, material didático integrado ao aplicativo, coffee break e certificado.',
    personas: ['aluno ou ex-aluno da VOX', 'quem quer palestrar', 'líder', 'vendedor'],
    painsSolved: [
      'querer ir além do básico',
      'posicionamento nas redes sociais',
      'vender e liderar com oratória',
    ],
    benefits: [
      'oratória avançada e de alta performance',
      'presença nas redes sociais',
      'caminho para palestras e treinamentos',
    ],
    salesArguments: [
      'Continua a experiência do curso que o aluno já fez',
      'Módulos de redes sociais, vendas, liderança e apresentações',
      '2 mentorias individuais',
    ],
  },
]

/**
 * Brings the catalog's course descriptions in line with the official material. A course that
 * already exists keeps its status, offers, prices and classes: only its description changes. A
 * course the tenant does not have yet is created as a draft, so no agent mentions it until the unit
 * confirms it sells it.
 */
export async function loadVoxCourses(
  db: Db,
  ctx: TenantContext,
): Promise<{ updated: string[]; created: string[] }> {
  const updated: string[] = []
  const created: string[] = []
  for (const [order, course] of VOX_COURSES.entries()) {
    const { slug, ...content } = course
    const existing = await db.product.findUnique({
      where: { tenantId_slug: { tenantId: ctx.tenantId, slug } },
      select: { id: true },
    })
    if (existing) {
      await db.product.update({ where: { id: existing.id }, data: content })
      updated.push(course.name)
    } else {
      await db.product.create({
        data: { ...content, slug, tenantId: ctx.tenantId, unitId: null, status: 'draft', order },
      })
      created.push(course.name)
    }
  }
  return { updated, created }
}
