import type { MorphismsMessages } from '@miorin/text-morphisms/react'
import type { LABELS } from './labels.js'

// PipelineEditor and its schema form. Dictation uses its own inline review.
type EditorMessages = Pick<MorphismsMessages,
  | 'addMorphism' | 'emptyPipeline' | 'moveUp' | 'moveDown' | 'remove'
  | 'moreActions' | 'enabled' | 'missingMorphismTitle' | 'missingMorphismHint'
  | 'addListItem' | 'removeListItem' | 'listItemPlaceholder' | 'selectPlaceholder'
  | 'roleRewrite' | 'roleValidate' | 'execLocal' | 'execModel' | 'execAsync'
  | Extract<keyof MorphismsMessages, `validation${string}`>>

const messages: Record<keyof typeof LABELS, EditorMessages> = {
  en: {
    addMorphism: 'Add step', emptyPipeline: 'No steps yet.',
    moveUp: 'Move up', moveDown: 'Move down', remove: 'Remove', moreActions: 'More actions', enabled: 'Enabled',
    missingMorphismTitle: 'Unregistered pass',
    missingMorphismHint: 'Preserved as read-only placeholder; original config is kept intact.',
    addListItem: 'Add', removeListItem: 'Remove item', listItemPlaceholder: 'Enter item...', selectPlaceholder: 'Select...',
    roleRewrite: 'Rewrite', roleValidate: 'Validate', execLocal: 'Local', execModel: 'Model', execAsync: 'Async',
    validationRequired: 'This field is required.', validationInvalidType: 'Expected {expected}.',
    validationInvalidEnum: 'Unsupported option.', validationOutOfRange: 'Value is out of range.',
    validationTooShort: 'Must be at least {min}.', validationTooLong: 'Must be at most {max}.',
    validationGeneric: 'Invalid value ({code}).',
  },
  zh: {
    addMorphism: '添加步骤', emptyPipeline: '还没有步骤。',
    moveUp: '上移', moveDown: '下移', remove: '移除', moreActions: '更多操作', enabled: '启用',
    missingMorphismTitle: '未注册的步骤', missingMorphismHint: '设置原样保留，仅供查看。',
    addListItem: '添加', removeListItem: '删除项', listItemPlaceholder: '输入条目…', selectPlaceholder: '请选择…',
    roleRewrite: '改写', roleValidate: '校验', execLocal: '本地', execModel: '模型', execAsync: '异步',
    validationRequired: '此项为必填。', validationInvalidType: '需要类型为 {expected}。',
    validationInvalidEnum: '不支持的选项。', validationOutOfRange: '数值超出允许范围。',
    validationTooShort: '不能少于 {min}。', validationTooLong: '不能超过 {max}。',
    validationGeneric: '配置值无效（{code}）。',
  },
  ja: {
    addMorphism: 'ステップを追加', emptyPipeline: 'ステップがありません。',
    moveUp: '上へ移動', moveDown: '下へ移動', remove: '取り除く', moreActions: 'その他の操作', enabled: '有効',
    missingMorphismTitle: '未登録のステップ', missingMorphismHint: '設定はそのまま保持され、読み取り専用で表示されます。',
    addListItem: '追加', removeListItem: '項目を削除', listItemPlaceholder: '項目を入力…', selectPlaceholder: '選択…',
    roleRewrite: '書き換え', roleValidate: '検証', execLocal: 'ローカル', execModel: 'モデル', execAsync: '非同期',
    validationRequired: '必須項目です。', validationInvalidType: '値の型は {expected} である必要があります。',
    validationInvalidEnum: 'この選択肢は使用できません。', validationOutOfRange: '値が範囲外です。',
    validationTooShort: '最小の長さは {min} です。', validationTooLong: '最大の長さは {max} です。',
    validationGeneric: '設定値が無効です（{code}）。',
  },
  de: {
    addMorphism: 'Schritt hinzufügen', emptyPipeline: 'Noch keine Schritte eingerichtet.',
    moveUp: 'Nach oben', moveDown: 'Nach unten', remove: 'Entfernen', moreActions: 'Weitere Aktionen', enabled: 'Aktiviert',
    missingMorphismTitle: 'Nicht registrierter Schritt', missingMorphismHint: 'Die Einstellungen bleiben erhalten und können nur gelesen werden.',
    addListItem: 'Hinzufügen', removeListItem: 'Eintrag entfernen', listItemPlaceholder: 'Eintrag eingeben…', selectPlaceholder: 'Auswählen…',
    roleRewrite: 'Überarbeiten', roleValidate: 'Prüfen', execLocal: 'Lokal', execModel: 'Modell', execAsync: 'Asynchron',
    validationRequired: 'Pflichtfeld.', validationInvalidType: 'Der Wert muss vom Typ {expected} sein.',
    validationInvalidEnum: 'Diese Option wird nicht unterstützt.', validationOutOfRange: 'Der Wert liegt außerhalb des zulässigen Bereichs.',
    validationTooShort: 'Die Mindestlänge beträgt {min}.', validationTooLong: 'Die maximale Länge beträgt {max}.',
    validationGeneric: 'Ungültiger Wert ({code}).',
  },
  es: {
    addMorphism: 'Añadir paso', emptyPipeline: 'Aún no se ha configurado ningún paso.',
    moveUp: 'Subir', moveDown: 'Bajar', remove: 'Quitar', moreActions: 'Más acciones', enabled: 'Activado',
    missingMorphismTitle: 'Paso sin registrar', missingMorphismHint: 'Los ajustes se conservan en modo de solo lectura.',
    addListItem: 'Añadir', removeListItem: 'Quitar elemento', listItemPlaceholder: 'Introduzca un elemento…', selectPlaceholder: 'Seleccione…',
    roleRewrite: 'Reescribir', roleValidate: 'Validar', execLocal: 'Local', execModel: 'Modelo', execAsync: 'Asíncrono',
    validationRequired: 'Campo obligatorio.', validationInvalidType: 'El valor debe ser de tipo {expected}.',
    validationInvalidEnum: 'Opción no admitida.', validationOutOfRange: 'El valor está fuera del intervalo permitido.',
    validationTooShort: 'La longitud mínima es {min}.', validationTooLong: 'La longitud máxima es {max}.',
    validationGeneric: 'Valor no válido ({code}).',
  },
  fr: {
    addMorphism: 'Ajouter une étape', emptyPipeline: 'Aucune étape configurée.',
    moveUp: 'Monter', moveDown: 'Descendre', remove: 'Retirer', moreActions: 'Autres actions', enabled: 'Activée',
    missingMorphismTitle: 'Étape non enregistrée', missingMorphismHint: 'Les paramètres sont conservés en lecture seule.',
    addListItem: 'Ajouter', removeListItem: 'Retirer l’élément', listItemPlaceholder: 'Saisissez un élément…', selectPlaceholder: 'Choisissez…',
    roleRewrite: 'Réécriture', roleValidate: 'Validation', execLocal: 'Local', execModel: 'Modèle', execAsync: 'Asynchrone',
    validationRequired: 'Champ obligatoire.', validationInvalidType: 'La valeur doit être de type {expected}.',
    validationInvalidEnum: 'Option non prise en charge.', validationOutOfRange: 'Valeur hors limites.',
    validationTooShort: 'La longueur minimale est de {min}.', validationTooLong: 'La longueur maximale est de {max}.',
    validationGeneric: 'Valeur incorrecte ({code}).',
  },
  pt: {
    addMorphism: 'Adicionar etapa', emptyPipeline: 'Nenhuma etapa configurada.',
    moveUp: 'Mover para cima', moveDown: 'Mover para baixo', remove: 'Remover', moreActions: 'Mais ações', enabled: 'Ativada',
    missingMorphismTitle: 'Etapa não registrada', missingMorphismHint: 'As configurações são mantidas no modo somente leitura.',
    addListItem: 'Adicionar', removeListItem: 'Remover item', listItemPlaceholder: 'Digite um item…', selectPlaceholder: 'Escolha…',
    roleRewrite: 'Reescrita', roleValidate: 'Validação', execLocal: 'Local', execModel: 'Modelo', execAsync: 'Assíncrono',
    validationRequired: 'Campo obrigatório.', validationInvalidType: 'O valor deve ser do tipo {expected}.',
    validationInvalidEnum: 'Opção não aceita.', validationOutOfRange: 'Valor fora do intervalo permitido.',
    validationTooShort: 'O comprimento mínimo é {min}.', validationTooLong: 'O comprimento máximo é {max}.',
    validationGeneric: 'Valor inválido ({code}).',
  },
  ru: {
    addMorphism: 'Добавить шаг', emptyPipeline: 'Шаги ещё не настроены.',
    moveUp: 'Переместить вверх', moveDown: 'Переместить вниз', remove: 'Убрать', moreActions: 'Другие действия', enabled: 'Включён',
    missingMorphismTitle: 'Незарегистрированный шаг', missingMorphismHint: 'Настройки сохранены и доступны только для чтения.',
    addListItem: 'Добавить', removeListItem: 'Убрать элемент', listItemPlaceholder: 'Введите элемент…', selectPlaceholder: 'Выберите…',
    roleRewrite: 'Правка', roleValidate: 'Проверка', execLocal: 'Локально', execModel: 'Модель', execAsync: 'Асинхронно',
    validationRequired: 'Обязательное поле.', validationInvalidType: 'Значение должно иметь тип {expected}.',
    validationInvalidEnum: 'Этот вариант не поддерживается.', validationOutOfRange: 'Значение вне допустимого диапазона.',
    validationTooShort: 'Минимальная длина — {min}.', validationTooLong: 'Максимальная длина — {max}.',
    validationGeneric: 'Недопустимое значение ({code}).',
  },
}

export function pipelineMessages(language = 'en'): Partial<MorphismsMessages> {
  const code = language.toLowerCase().split(/[-_]/, 1)[0]
  return Object.hasOwn(messages, code) ? messages[code as keyof typeof messages] : messages.en
}
