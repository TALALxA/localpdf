import type { PdfFormFieldInfo } from '../../lib/types';

export interface FormFieldValueState {
  textValue: string;
  checked: boolean;
}

interface FormWidgetsOverlayProps {
  fields: PdfFormFieldInfo[];
  formValues: Record<string, FormFieldValueState>;
  radioNamePrefix: string;
  fontSizePx?: number;
  stopPointerPropagation?: boolean;
  onUpdateField: (
    field: PdfFormFieldInfo,
    next: FormFieldValueState,
    coalesce?: boolean
  ) => void;
}

/**
 * Shared interactive AcroForm widget overlay used by both `ViewerShell` and `EditTool`.
 */
export function FormWidgetsOverlay({
  fields,
  formValues,
  radioNamePrefix,
  fontSizePx,
  stopPointerPropagation = false,
  onUpdateField,
}: FormWidgetsOverlayProps) {
  if (fields.length === 0) return null;

  return (
    <>
      {fields.map((field) => {
        const state = formValues[field.widgetId] ?? {
          textValue: field.textValue,
          checked: field.checked,
        };

        return (
          <div
            key={field.widgetId}
            onPointerDown={
              stopPointerPropagation ? (e) => e.stopPropagation() : undefined
            }
            style={{
              left: `${field.rect.left * 100}%`,
              top: `${field.rect.top * 100}%`,
              width: `${field.rect.width * 100}%`,
              height: `${field.rect.height * 100}%`,
            }}
            title={field.fieldName || 'Interactive form field'}
            className="absolute z-15 bg-sky-500/10 hover:bg-sky-500/18 ring-1 ring-sky-500/40 focus-within:ring-2 focus-within:ring-rose-500 focus-within:bg-white/95 rounded-[2px] flex items-center"
          >
            {field.fieldKind === 'checkbox' ? (
              <input
                type="checkbox"
                disabled={field.readOnly}
                checked={state.checked}
                onChange={(e) =>
                  onUpdateField(
                    field,
                    { ...state, checked: e.target.checked },
                    false
                  )
                }
                className="w-full h-full accent-rose-600 cursor-pointer m-0"
              />
            ) : field.fieldKind === 'radio' ? (
              <input
                type="radio"
                disabled={field.readOnly}
                name={`${radioNamePrefix}_${field.fieldName}`}
                checked={state.checked}
                onChange={() =>
                  onUpdateField(field, { ...state, checked: true }, false)
                }
                className="w-full h-full accent-rose-600 cursor-pointer m-0"
              />
            ) : field.fieldKind === 'combo' || field.fieldKind === 'list' ? (
              <select
                disabled={field.readOnly}
                value={state.textValue}
                onChange={(e) =>
                  onUpdateField(
                    field,
                    { ...state, textValue: e.target.value },
                    false
                  )
                }
                className="w-full h-full text-xs px-1 bg-transparent text-slate-900 focus:outline-none"
              >
                <option value="">—</option>
                {field.options.map((opt) => (
                  <option key={opt} value={opt}>
                    {opt}
                  </option>
                ))}
              </select>
            ) : field.fieldKind === 'multilineText' ? (
              <textarea
                dir="auto"
                disabled={field.readOnly}
                value={state.textValue}
                onChange={(e) =>
                  onUpdateField(
                    field,
                    { ...state, textValue: e.target.value },
                    true
                  )
                }
                style={fontSizePx ? { fontSize: `${fontSizePx}px` } : undefined}
                className="w-full h-full p-1 text-xs bg-transparent text-slate-900 resize-none focus:outline-none"
              />
            ) : (
              <input
                type="text"
                dir="auto"
                disabled={field.readOnly}
                value={state.textValue}
                onChange={(e) =>
                  onUpdateField(
                    field,
                    { ...state, textValue: e.target.value },
                    true
                  )
                }
                style={fontSizePx ? { fontSize: `${fontSizePx}px` } : undefined}
                className="w-full h-full px-1 text-xs bg-transparent text-slate-900 focus:outline-none"
              />
            )}
          </div>
        );
      })}
    </>
  );
}
