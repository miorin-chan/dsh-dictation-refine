import type { MorphismsMessages } from '@miorin/text-morphisms/react'
import type { LABELS } from './labels.js'

type EditorMessages = Pick<MorphismsMessages,
  'addMorphism' | 'emptyPipeline' | 'remove' | 'moreActions' | 'enabled' | 'execLocal'>

const messages: Record<keyof typeof LABELS, EditorMessages> = {
  en: {
    addMorphism: 'Add step', emptyPipeline: 'No steps yet.',
    remove: 'Remove', moreActions: 'More actions', enabled: 'Enabled',
    execLocal: 'Local',
  },
  zh: {
    addMorphism: '添加步骤', emptyPipeline: '还没有步骤。',
    remove: '移除', moreActions: '更多操作', enabled: '启用',
    execLocal: '本地',
  },
  ja: {
    addMorphism: 'ステップを追加', emptyPipeline: 'ステップがありません。',
    remove: '取り除く', moreActions: 'その他の操作', enabled: '有効',
    execLocal: 'ローカル',
  },
  de: {
    addMorphism: 'Schritt hinzufügen', emptyPipeline: 'Noch keine Schritte eingerichtet.',
    remove: 'Entfernen', moreActions: 'Weitere Aktionen', enabled: 'Aktiviert',
    execLocal: 'Lokal',
  },
  es: {
    addMorphism: 'Añadir paso', emptyPipeline: 'Aún no se ha configurado ningún paso.',
    remove: 'Quitar', moreActions: 'Más acciones', enabled: 'Activado',
    execLocal: 'Local',
  },
  fr: {
    addMorphism: 'Ajouter une étape', emptyPipeline: 'Aucune étape configurée.',
    remove: 'Retirer', moreActions: 'Autres actions', enabled: 'Activée',
    execLocal: 'Local',
  },
  pt: {
    addMorphism: 'Adicionar etapa', emptyPipeline: 'Nenhuma etapa configurada.',
    remove: 'Remover', moreActions: 'Mais ações', enabled: 'Ativada',
    execLocal: 'Local',
  },
  ru: {
    addMorphism: 'Добавить шаг', emptyPipeline: 'Шаги ещё не настроены.',
    remove: 'Убрать', moreActions: 'Другие действия', enabled: 'Включён',
    execLocal: 'Локально',
  },
}

export function pipelineMessages(language = 'en'): EditorMessages {
  const code = language.toLowerCase().split(/[-_]/, 1)[0]
  return Object.hasOwn(messages, code) ? messages[code as keyof typeof messages] : messages.en
}
