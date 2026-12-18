import { KNOBS_LABELS, type KnobsLocale } from '@miorin/dsh-plugin-knobs-ui'
import { glossaryLabels } from '../lib/glossary-labels.js'

const common = {
  zh: {
    title: '整理设置', retry: '重新加载', loading: '正在加载…',
    support: '自动精简目前只能配合千问模型，因为只有千问在转写时接入可选文本接口。任何来源的草稿都可以手动整理。',
    incompatible: "当前 DSH 未提供所需的界面组件。请更新 DSH 后重新打开插件页。",
    cancel: "取消",
    remove: "删除",
    cleanup: '自动精简口述',
    detail: '去掉中文口述中明显的停顿和重复起头，也会连写英文缩写（D S H → DSH）。自动精简无法撤销。关闭后可先在草稿中预览。',
  },
  en: {
    title: 'Refine settings', retry: 'Reload', loading: 'Loading…',
    support: 'Automatic cleanup works only with Qwen, because only Qwen calls the optional text interface at transcription time. You can refine drafts from any source manually.',
    incompatible: "Required UI controls are unavailable. Update DSH and reopen this page.",
    cancel: "Cancel",
    remove: "Delete",
    cleanup: 'Clean up dictation automatically',
    detail: 'Removes Chinese fillers and repeated openings, and joins English initials (D S H → DSH). Automatic edits cannot be undone. Turn this off to preview edits in your draft.',
  },
  ja: {
    title: '整理の設定', retry: '再読み込み', loading: '読み込み中…',
    support: '自動整理は現在 Qwen のみに対応します。Qwen だけが文字起こし時に任意のテキスト処理インターフェースを呼び出すためです。どの入力元の下書きも手動で整理できます。',
    incompatible: "必要な UI 部品を利用できません。DSH を更新してこの画面を開き直してください。",
    cancel: "キャンセル",
    remove: "削除",
    cleanup: '音声入力を自動整理',
    detail: '中国語のつなぎ言葉や出だしの重複、英語の略語の空白（D S H → DSH）を省きます。自動整理は取り消せません。下書きで先に確認するにはオフにしてください。',
  },
  de: {
    title: 'Einstellungen zum Verfeinern', retry: 'Neu laden', loading: 'Wird geladen …',
    support: 'Die automatische Bereinigung funktioniert nur mit Qwen, da nur Qwen beim Transkribieren die optionale Text-Schnittstelle aufruft. Entwürfe jeder Quelle lassen sich manuell verfeinern.',
    incompatible: "Erforderliche Bedienelemente fehlen. Aktualisiere DSH und öffne diese Seite erneut.",
    cancel: "Abbrechen",
    remove: "Löschen",
    cleanup: 'Diktat automatisch bereinigen',
    detail: 'Entfernt chinesische Fülllaute und doppelte Satzanfänge sowie Leerzeichen in englischen Kürzeln (D S H → DSH). Nur manuelle Änderungen im Entwurf lassen sich vorab prüfen und rückgängig machen.',
  },
  fr: {
    title: 'Réglages de l’affinage', retry: 'Recharger', loading: 'Chargement…',
    support: 'Le nettoyage automatique fonctionne uniquement avec Qwen, car seul Qwen appelle l’interface de texte facultative pendant la transcription. Vous pouvez affiner manuellement un brouillon de n’importe quelle source.',
    incompatible: "Certains composants sont indisponibles. Mettez à jour DSH et rouvrez cette page.",
    cancel: "Annuler",
    remove: "Supprimer",
    cleanup: 'Nettoyer automatiquement la dictée',
    detail: 'Retire les hésitations et les débuts de phrase répétés en chinois, ainsi que les espaces dans les sigles anglais (D S H → DSH). Seules les corrections manuelles du brouillon peuvent être prévisualisées et annulées.',
  },
  es: {
    title: 'Ajustes de refinado', retry: 'Volver a cargar', loading: 'Cargando…',
    support: 'La limpieza automática solo funciona con Qwen, porque solo Qwen llama a la interfaz de texto opcional al transcribir. Puedes refinar manualmente borradores de cualquier origen.',
    incompatible: "Faltan controles de la interfaz. Actualiza DSH y vuelve a abrir esta página.",
    cancel: "Cancelar",
    remove: "Eliminar",
    cleanup: 'Limpiar el dictado automáticamente',
    detail: 'Quita muletillas e inicios repetidos en chino y espacios en las siglas en inglés (D S H → DSH). Solo puedes previsualizar y deshacer las correcciones manuales del borrador.',
  },
  pt: {
    title: 'Ajustes de refinamento', retry: 'Recarregar', loading: 'Carregando…',
    support: 'A limpeza automática funciona apenas com o Qwen, pois só o Qwen chama a interface de texto opcional na transcrição. Você pode refinar manualmente rascunhos de qualquer origem.',
    incompatible: "Faltam controles da interface. Atualize o DSH e reabra esta página.",
    cancel: "Cancelar",
    remove: "Excluir",
    cleanup: 'Limpar ditado automaticamente',
    detail: 'Remove hesitações e inícios repetidos em chinês e espaços nas siglas em inglês (D S H → DSH). Só é possível visualizar e desfazer as correções manuais no rascunho.',
  },
  ru: {
    title: 'Настройки улучшения', retry: 'Загрузить заново', loading: 'Загрузка…',
    support: 'Автоматическая очистка работает только с Qwen: только Qwen вызывает необязательный текстовый интерфейс при транскрибировании. Любой черновик можно улучшить вручную.',
    incompatible: "Необходимые компоненты недоступны. Обновите DSH и снова откройте эту страницу.",
    cancel: "Отмена",
    remove: "Удалить",
    cleanup: 'Автоматически редактировать диктовку',
    detail: 'Убирает междометия и повторы в начале фраз на китайском, а также пробелы в английских сокращениях (D S H → DSH). Просмотреть заранее и отменить можно только ручные правки в черновике.',
  },
}

function labels(language: KnobsLocale) {
  return { ...KNOBS_LABELS[language], ...common[language], ...glossaryLabels[language] }
}

export const LABELS = {
  en: labels('en'), zh: labels('zh'), ja: labels('ja'), de: labels('de'),
  fr: labels('fr'), es: labels('es'), pt: labels('pt'), ru: labels('ru'),
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'dsh-dictation-refine': keyof typeof LABELS.en
  }
}
