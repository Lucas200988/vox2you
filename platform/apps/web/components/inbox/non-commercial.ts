/** Mirrors NON_COMMERCIAL_REASONS in @vox/shared (the web app does not import it). */
export const NON_COMMERCIAL_REASONS = [
  { key: 'curriculo', label: 'Currículo / vaga' },
  { key: 'pessoal', label: 'Assunto pessoal' },
  { key: 'outra_unidade', label: 'Outra unidade VOX2you' },
  { key: 'interno', label: 'Assunto interno' },
  { key: 'fornecedor', label: 'Fornecedor / parceiro' },
  { key: 'outro', label: 'Outro' },
] as const

export function nonCommercialLabel(key: string | null | undefined): string {
  return NON_COMMERCIAL_REASONS.find((r) => r.key === key)?.label ?? 'Não comercial'
}
