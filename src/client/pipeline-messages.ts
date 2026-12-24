import { MESSAGES_EN, MESSAGES_ZH, type MorphismsMessages } from '@miorin/text-morphisms/react'
import type { LABELS } from './labels.js'

// PipelineEditor and its schema form. Dictation uses its own inline review.
type EditorMessages = Pick<MorphismsMessages,
  | 'addMorphism' | 'selectMorphismPlaceholder' | 'emptyPipeline' | 'moveUp' | 'moveDown' | 'remove'
  | 'configure' | 'hideConfig' | 'enabled' | 'missingMorphismTitle' | 'missingMorphismHint'
  | 'addListItem' | 'removeListItem' | 'listItemPlaceholder' | 'selectPlaceholder'
  | 'roleRewrite' | 'roleValidate' | 'roleSegment' | 'execLocal' | 'execModel' | 'execAsync'
  | Extract<keyof MorphismsMessages, `validation${string}`>>

const messages: Record<keyof typeof LABELS, EditorMessages> = {
  en: MESSAGES_EN,
  zh: MESSAGES_ZH,
  ja: {
    addMorphism: 'ステップを追加', selectMorphismPlaceholder: '追加するステップを選択…', emptyPipeline: 'ステップがありません。',
    moveUp: '上へ移動', moveDown: '下へ移動', remove: '取り除く', configure: '設定', hideConfig: '閉じる', enabled: '有効',
    missingMorphismTitle: '未登録のステップ', missingMorphismHint: '設定はそのまま保持され、読み取り専用で表示されます。',
    addListItem: '追加', removeListItem: '項目を削除', listItemPlaceholder: '項目を入力…', selectPlaceholder: '選択…',
    roleRewrite: '書き換え', roleValidate: '検証', roleSegment: '分割', execLocal: 'ローカル', execModel: 'モデル', execAsync: '非同期',
    validationRequired: '必須項目です。', validationInvalidType: '値の型は {expected} である必要があります。',
    validationInvalidEnum: 'この選択肢は使用できません。', validationOutOfRange: '値が範囲外です。',
    validationTooShort: '最小の長さは {min} です。', validationTooLong: '最大の長さは {max} です。',
    validationGeneric: '設定値が無効です（{code}）。',
  },
  de: {
    addMorphism: 'Schritt hinzufügen', selectMorphismPlaceholder: 'Schritt auswählen…', emptyPipeline: 'Noch keine Schritte eingerichtet.',
    moveUp: 'Nach oben', moveDown: 'Nach unten', remove: 'Entfernen', configure: 'Konfigurieren', hideConfig: 'Einklappen', enabled: 'Aktiviert',
    missingMorphismTitle: 'Nicht registrierter Schritt', missingMorphismHint: 'Die Einstellungen bleiben erhalten und können nur gelesen werden.',
    addListItem: 'Hinzufügen', removeListItem: 'Eintrag entfernen', listItemPlaceholder: 'Eintrag eingeben…', selectPlaceholder: 'Auswählen…',
    roleRewrite: 'Überarbeiten', roleValidate: 'Prüfen', roleSegment: 'Aufteilen', execLocal: 'Lokal', execModel: 'Modell', execAsync: 'Asynchron',
    validationRequired: 'Pflichtfeld.', validationInvalidType: 'Der Wert muss vom Typ {expected} sein.',
    validationInvalidEnum: 'Diese Option wird nicht unterstützt.', validationOutOfRange: 'Der Wert liegt außerhalb des zulässigen Bereichs.',
    validationTooShort: 'Die Mindestlänge beträgt {min}.', validationTooLong: 'Die maximale Länge beträgt {max}.',
    validationGeneric: 'Ungültiger Wert ({code}).',
  },
  es: {
    addMorphism: 'Añadir paso', selectMorphismPlaceholder: 'Seleccione un paso…', emptyPipeline: 'Aún no se ha configurado ningún paso.',
    moveUp: 'Subir', moveDown: 'Bajar', remove: 'Quitar', configure: 'Configurar', hideConfig: 'Ocultar', enabled: 'Activado',
    missingMorphismTitle: 'Paso sin registrar', missingMorphismHint: 'Los ajustes se conservan en modo de solo lectura.',
    addListItem: 'Añadir', removeListItem: 'Quitar elemento', listItemPlaceholder: 'Introduzca un elemento…', selectPlaceholder: 'Seleccione…',
    roleRewrite: 'Reescribir', roleValidate: 'Validar', roleSegment: 'Segmentar', execLocal: 'Local', execModel: 'Modelo', execAsync: 'Asíncrono',
    validationRequired: 'Campo obligatorio.', validationInvalidType: 'El valor debe ser de tipo {expected}.',
    validationInvalidEnum: 'Opción no admitida.', validationOutOfRange: 'El valor está fuera del intervalo permitido.',
    validationTooShort: 'La longitud mínima es {min}.', validationTooLong: 'La longitud máxima es {max}.',
    validationGeneric: 'Valor no válido ({code}).',
  },
  fr: {
    addMorphism: 'Ajouter une étape', selectMorphismPlaceholder: 'Choisissez une étape…', emptyPipeline: 'Aucune étape configurée.',
    moveUp: 'Monter', moveDown: 'Descendre', remove: 'Retirer', configure: 'Configurer', hideConfig: 'Masquer', enabled: 'Activée',
    missingMorphismTitle: 'Étape non enregistrée', missingMorphismHint: 'Les paramètres sont conservés en lecture seule.',
    addListItem: 'Ajouter', removeListItem: 'Retirer l’élément', listItemPlaceholder: 'Saisissez un élément…', selectPlaceholder: 'Choisissez…',
    roleRewrite: 'Réécriture', roleValidate: 'Validation', roleSegment: 'Segmenter', execLocal: 'Local', execModel: 'Modèle', execAsync: 'Asynchrone',
    validationRequired: 'Champ obligatoire.', validationInvalidType: 'La valeur doit être de type {expected}.',
    validationInvalidEnum: 'Option non prise en charge.', validationOutOfRange: 'Valeur hors limites.',
    validationTooShort: 'La longueur minimale est de {min}.', validationTooLong: 'La longueur maximale est de {max}.',
    validationGeneric: 'Valeur incorrecte ({code}).',
  },
  pt: {
    addMorphism: 'Adicionar etapa', selectMorphismPlaceholder: 'Escolha uma etapa…', emptyPipeline: 'Nenhuma etapa configurada.',
    moveUp: 'Mover para cima', moveDown: 'Mover para baixo', remove: 'Remover', configure: 'Configurar', hideConfig: 'Ocultar', enabled: 'Ativada',
    missingMorphismTitle: 'Etapa não registrada', missingMorphismHint: 'As configurações são mantidas no modo somente leitura.',
    addListItem: 'Adicionar', removeListItem: 'Remover item', listItemPlaceholder: 'Digite um item…', selectPlaceholder: 'Escolha…',
    roleRewrite: 'Reescrita', roleValidate: 'Validação', roleSegment: 'Segmentar', execLocal: 'Local', execModel: 'Modelo', execAsync: 'Assíncrono',
    validationRequired: 'Campo obrigatório.', validationInvalidType: 'O valor deve ser do tipo {expected}.',
    validationInvalidEnum: 'Opção não aceita.', validationOutOfRange: 'Valor fora do intervalo permitido.',
    validationTooShort: 'O comprimento mínimo é {min}.', validationTooLong: 'O comprimento máximo é {max}.',
    validationGeneric: 'Valor inválido ({code}).',
  },
  ru: {
    addMorphism: 'Добавить шаг', selectMorphismPlaceholder: 'Выберите шаг…', emptyPipeline: 'Шаги ещё не настроены.',
    moveUp: 'Переместить вверх', moveDown: 'Переместить вниз', remove: 'Убрать', configure: 'Настроить', hideConfig: 'Свернуть', enabled: 'Включён',
    missingMorphismTitle: 'Незарегистрированный шаг', missingMorphismHint: 'Настройки сохранены и доступны только для чтения.',
    addListItem: 'Добавить', removeListItem: 'Убрать элемент', listItemPlaceholder: 'Введите элемент…', selectPlaceholder: 'Выберите…',
    roleRewrite: 'Правка', roleValidate: 'Проверка', roleSegment: 'Разбиение', execLocal: 'Локально', execModel: 'Модель', execAsync: 'Асинхронно',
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
