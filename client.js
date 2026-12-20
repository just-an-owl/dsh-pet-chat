/** Browser panel for Desktop Pet settings and diagnostics. */
window.__ModuleLoader__.load({
  id: 'dsh-pet-chat',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React
    const API = '/api/desktop-pet'
    const MAX_UPLOAD_FILES = 50
    const SIGNALS = ['finished', 'question', 'approval', 'error', 'waiting']
    const CORNERS = ['bottom-right', 'bottom-left', 'top-right', 'top-left']
    const MODES = ['auto', 'untilAck']
    const PICKS = ['random', 'cycle']
    const KINDS = ['static', 'gif', 'sprite']

    const RU = {
      'entry.label': 'Desktop Pet',
      'section.general': 'Общие',
      'section.behavior': 'Поведение',
      'section.images': 'Картинки',
      'section.check': 'Проверка',
      'field.enabled': 'Включить плагин',
      'field.prestart': 'Предзапускать оверлей',
      'field.size': 'Размер, DIP (32–512)',
      'field.corner': 'Угол',
      'field.monitor': 'Монитор',
      'field.margin': 'Отступ, DIP (0–256)',
      'field.suppressWhenFocused': 'Не показывать, если сессия активна в DSH',
      'field.clickable': 'Клик по силуэту',
      'field.dismissMode': 'Режим скрытия',
      'field.dismissSeconds': 'Секунд показа',
      'field.throttleSeconds': 'Троттлинг, с',
      'field.blockingRotateSeconds': 'Ротация блокирующих, с',
      'field.maxRepeats': 'Повторов (1–10)',
      'field.queueTtlSeconds': 'TTL очереди, с',
      'field.queueMaxLength': 'Максимум в очереди',
      'field.restoreMax': 'Восстановить waiting, шт.',
      'field.starvationSeconds': 'Защита от голодания, с',
      'field.clickAck': 'Клик подтверждает finished/error',
      'field.openUrlTemplate': 'Шаблон URL с {sessionId}',
      'field.confirmHost': 'Подтвердить хост',
      'field.restartBackoff': 'Паузы перезапуска (через запятую)',
      'action.save': 'Сохранить',
      'action.saved': 'Сохранено',
      'action.upload': 'Загрузить картинки',
      'label.uploadProgress': 'Обработано',
      'label.of': 'из',
      'msg.rejected': 'Отклонено',
      'msg.unconfirmed': 'Нет подтверждения',
      'err.uploadLimit': 'Слишком много файлов. Выберите не более',
      'err.uploadResponse': 'Сервер не подтвердил результат загрузки',
      'action.delete': 'Удалить',
      'action.retry': 'Повторить запуск',
      'action.hide': 'Скрыть на 10 мин',
      'action.clear': 'Снять',
      'action.test': 'Показать тест',
      'label.status': 'Статус оверлея',
      'label.error': 'Ошибка',
      'label.assets': 'Картинки',
      'label.assetsEmpty': 'Картинок нет — используется заглушка',
      'label.bindings': 'Привязки картинок',
      'label.activeSignals': 'Активные сигналы',
      'label.noSignals': 'Активных сигналов нет',
      'label.loading': 'Загрузка…',
      'label.placeholder': 'заглушка',
      'label.animation': 'Анимация',
      'label.pick': 'Выбор',
      'label.retry': 'Повторить',
      'kind.static': 'Статичная',
      'kind.gif': 'GIF',
      'kind.sprite': 'Спрайт',
      'type.finished': 'Ход завершён',
      'type.question': 'Вопрос',
      'type.approval': 'Одобрение',
      'type.error': 'Ошибка',
      'type.waiting': 'Ожидает ответа',
      'corner.bottom-right': 'Справа снизу',
      'corner.bottom-left': 'Слева снизу',
      'corner.top-right': 'Справа сверху',
      'corner.top-left': 'Слева сверху',
      'mode.auto': 'По таймеру',
      'mode.untilAck': 'До реакции',
      'pick.random': 'Случайно',
      'pick.cycle': 'По кругу',
      'hint.rotateZero': 'Ротация выключена: при двух блокирующих второй не покажется.',
      'hint.restoreZero': 'Отложенные waiting не восстановятся после перезапуска.',
      'err.load': 'Не удалось загрузить настройки',
      'err.saved': 'Сохранение отклонено',
      'err.testActive': 'Идёт реальный показ — тест недоступен',
      'stage.showing': 'показан',
      'stage.suppressed': 'подавлен',
      'msg.existing': 'Файл уже есть',
      'msg.uploaded': 'Загружено',
    }
    const EN = {
      'entry.label': 'Desktop Pet',
      'section.general': 'General',
      'section.behavior': 'Behavior',
      'section.images': 'Pictures',
      'section.check': 'Diagnostics',
      'field.enabled': 'Enable plugin',
      'field.prestart': 'Start overlay in advance',
      'field.size': 'Size, DIP (32–512)',
      'field.corner': 'Corner',
      'field.monitor': 'Monitor',
      'field.margin': 'Margin, DIP (0–256)',
      'field.suppressWhenFocused': "Don't show while this session is active in DSH",
      'field.clickable': 'Click on the silhouette',
      'field.dismissMode': 'Dismiss mode',
      'field.dismissSeconds': 'Show duration, s',
      'field.throttleSeconds': 'Throttle, s',
      'field.blockingRotateSeconds': 'Blocking rotation, s',
      'field.maxRepeats': 'Repeats (1–10)',
      'field.queueTtlSeconds': 'Queue TTL, s',
      'field.queueMaxLength': 'Queue capacity',
      'field.restoreMax': 'Restore waiting, max',
      'field.starvationSeconds': 'Anti-starvation, s',
      'field.clickAck': 'Click acknowledges finished/error',
      'field.openUrlTemplate': 'URL template with {sessionId}',
      'field.confirmHost': 'Confirm host',
      'field.restartBackoff': 'Restart delays (comma-separated)',
      'action.save': 'Save',
      'action.saved': 'Saved',
      'action.upload': 'Upload pictures',
      'label.uploadProgress': 'Processed',
      'label.of': 'of',
      'msg.rejected': 'Rejected',
      'msg.unconfirmed': 'Unconfirmed',
      'err.uploadLimit': 'Too many files. Select at most',
      'err.uploadResponse': 'The server did not confirm the upload result',
      'action.delete': 'Delete',
      'action.retry': 'Retry launch',
      'action.hide': 'Hide 10 min',
      'action.clear': 'Dismiss',
      'action.test': 'Show test',
      'label.status': 'Overlay status',
      'label.error': 'Error',
      'label.assets': 'Pictures',
      'label.assetsEmpty': 'No pictures — the placeholder is used',
      'label.bindings': 'Picture bindings',
      'label.activeSignals': 'Active signals',
      'label.noSignals': 'No active signals',
      'label.loading': 'Loading…',
      'label.placeholder': 'placeholder',
      'label.animation': 'Animation',
      'label.pick': 'Pick',
      'label.retry': 'Retry',
      'kind.static': 'Still',
      'kind.gif': 'GIF',
      'kind.sprite': 'Sprite',
      'type.finished': 'Turn finished',
      'type.question': 'Question',
      'type.approval': 'Approval',
      'type.error': 'Error',
      'type.waiting': 'Waiting for input',
      'corner.bottom-right': 'Bottom right',
      'corner.bottom-left': 'Bottom left',
      'corner.top-right': 'Top right',
      'corner.top-left': 'Top left',
      'mode.auto': 'By timer',
      'mode.untilAck': 'Until acknowledged',
      'pick.random': 'Random',
      'pick.cycle': 'Cycle',
      'hint.rotateZero': "Rotation is off: with two blocking signals the second won't appear.",
      'hint.restoreZero': 'Deferred waiting questions will not be restored after a restart.',
      'err.load': 'Failed to load settings',
      'err.saved': 'Save rejected',
      'err.testActive': 'A real show is active — test unavailable',
      'stage.showing': 'shown',
      'stage.suppressed': 'suppressed',
      'msg.existing': 'The file already exists',
      'msg.uploaded': 'Uploaded',
    }
    let t = key => EN[key] ?? key

    /** Host of an openUrl template, or '' when it cannot be parsed. */
    function templateHost(template) {
      if (typeof template !== 'string' || template.trim() === '') return ''
      try {
        return new URL(template.trim().replace(/\{sessionId\}/g, 'session')).hostname.toLowerCase()
      } catch {
        return ''
      }
    }

    function needsHostConfirm(template) {
      const host = templateHost(template)
      if (host === '') return false
      try { return host !== new URL(document.baseURI).hostname.toLowerCase() } catch { return true }
    }

    function resolveApi(path) {
      if (typeof document === 'undefined') return path
      try { return new URL(path.slice(1), document.baseURI).href } catch { return path }
    }

    async function readJson(response) {
      let body = {}
      try { body = await response.json() } catch {}
      if (!response.ok || body.ok === false) {
        throw new Error(typeof body.error === 'string' ? body.error : `HTTP ${response.status}`)
      }
      return body
    }

    async function apiGet(path, signal) {
      return readJson(await fetch(resolveApi(API + path), { headers: { accept: 'application/json' }, signal }))
    }

    async function apiPost(path, payload) {
      return readJson(await fetch(resolveApi(API + path), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-desktop-pet': '1' },
        body: JSON.stringify(payload ?? {}),
      }))
    }

    const styles = {
      root: { display: 'flex', flexDirection: 'column', gap: '16px', padding: '4px 0 24px', fontSize: '13px', lineHeight: 1.45 },
      section: { border: '1px solid var(--dsw-alias-border, rgba(127,127,127,.3))', borderRadius: '10px', padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '10px' },
      title: { fontWeight: 600, fontSize: '14px', margin: 0 },
      row: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' },
      label: { opacity: 0.85 },
      input: { padding: '4px 6px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border, rgba(127,127,127,.4))', background: 'var(--dsw-alias-bg-input, transparent)', color: 'inherit', minWidth: '64px' },
      select: { padding: '4px 6px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border, rgba(127,127,127,.4))', background: 'var(--dsw-alias-bg-input, transparent)', color: 'inherit' },
      button: { padding: '5px 10px', borderRadius: '7px', border: '1px solid var(--dsw-alias-border, rgba(127,127,127,.4))', background: 'var(--dsw-alias-bg-button, transparent)', color: 'inherit', cursor: 'pointer' },
      buttonDisabled: { opacity: 0.5, cursor: 'not-allowed' },
      hint: { fontSize: '12px', opacity: 0.75 },
      error: { color: 'var(--dsw-alias-text-danger, #c33)', fontSize: '12px' },
      grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))', gap: '10px' },
      thumb: { width: '100%', aspectRatio: '1 / 1', overflow: 'hidden', background: 'repeating-conic-gradient(rgba(127,127,127,.15) 0 25%, transparent 0 50%) 0 0 / 16px 16px', borderRadius: '8px' },
      preview: { display: 'block', width: '100%', height: '100%', objectFit: 'contain' },
      badge: { fontSize: '11px', opacity: 0.7, wordBreak: 'break-all' },
      signalRow: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', padding: '6px 0', borderTop: '1px dashed var(--dsw-alias-border, rgba(127,127,127,.25))' },
    }

    function AssetThumb(props) {
      const frame = useRef(null)
      const [visible, setVisible] = useState(typeof IntersectionObserver === 'undefined')
      useEffect(() => {
        if (typeof IntersectionObserver === 'undefined') return
        const observer = new IntersectionObserver(entries => {
          setVisible(entries[entries.length - 1].isIntersecting)
        }, { rootMargin: '160px' })
        observer.observe(frame.current)
        return () => observer.disconnect()
      }, [])
      // Reserve the space even when the preview releases its decoded image.
      return h('div', { ref: frame, style: styles.thumb }, visible ? h(AssetPreview, props) : null)
    }

    function AssetPreview({ src, alt }) {
      const [url, setUrl] = useState(null)
      useEffect(() => {
        const controller = new AbortController()
        let objectUrl
        const load = async () => {
          try {
            // The panel header also works on browsers without Fetch Metadata.
            const response = await fetch(src, {
              headers: { 'x-desktop-pet': '1' },
              cache: 'force-cache',
              signal: controller.signal,
            })
            if (!response.ok) return
            const blob = await response.blob()
            if (controller.signal.aborted) return
            objectUrl = URL.createObjectURL(blob)
            setUrl(objectUrl)
          } catch {
            if (!controller.signal.aborted) setUrl(src)
          }
        }
        void load()
        return () => {
          controller.abort()
          if (objectUrl) URL.revokeObjectURL(objectUrl)
        }
      }, [src])
      return url ? h('img', { src: url, alt, style: styles.preview }) : null
    }

    function Section(props) {
      return h('section', { style: styles.section },
        h('h3', { style: styles.title }, props.title),
        props.children)
    }

    function Field(props) {
      return h('div', { style: styles.row },
        h('div', { style: { display: 'flex', flexDirection: 'column' } },
          h('span', { style: styles.label }, props.label),
          props.hint ? h('span', { style: styles.hint }, props.hint) : null),
        props.children)
    }

    function NumberInput(props) {
      return h('input', {
        type: 'number',
        value: props.value ?? '',
        min: props.min,
        max: props.max,
        step: props.step ?? 1,
        disabled: props.disabled,
        style: { ...styles.input, width: '90px' },
        onChange: event => {
          const raw = event.target.value
          props.onChange(raw === '' ? null : Number(raw))
        },
      })
    }

    function Checkbox(props) {
      return h('input', {
        type: 'checkbox',
        checked: props.checked === true,
        onChange: event => props.onChange(event.target.checked),
      })
    }

    function Select(props) {
      return h('select', {
        style: styles.select,
        value: props.value,
        disabled: props.disabled,
        onChange: event => props.onChange(event.target.value),
      }, props.options.map(option =>
        h('option', { key: option.value, value: option.value }, option.label)))
    }

    function ErrorLine(props) {
      return props.text ? h('div', { style: styles.error, role: 'alert' }, props.text) : null
    }

    function UploadStatus({ batch }) {
      if (!batch) return null
      if (batch.tooMany) return h(ErrorLine, { text: `${t('err.uploadLimit')} ${MAX_UPLOAD_FILES}.` })
      const { results, done, total } = batch
      if (!results) {
        return h('div', { role: 'status' },
          `${t('label.uploadProgress')}: ${done} ${t('label.of')} ${total}`,
          h('progress', { style: { display: 'block', width: '100%' }, value: done, max: total }))
      }
      const counts = { uploaded: 0, existing: 0, rejected: 0, unconfirmed: 0 }
      for (const result of results) counts[result.status]++
      const describe = ({ name, status, error }) => `${name} — ${t('msg.' + status)}${error ? ': ' + error : ''}`
      if (results.length === 1) {
        const [result] = results
        if (result.error) return h(ErrorLine, { text: describe(result) })
        return h('div', { role: 'status' }, t('msg.' + result.status))
      }
      const summary = Object.entries(counts)
        .filter(([status, count]) => status !== 'unconfirmed' || count > 0)
        .map(([status, count]) => `${t('msg.' + status)}: ${count}`).join(' · ')
      return h('details', { open: counts.rejected + counts.unconfirmed > 0 },
        h('summary', { style: { cursor: 'pointer' } }, h('span', { role: 'status' }, summary)),
        h('ol', { style: { maxHeight: '220px', overflowY: 'auto', overflowWrap: 'anywhere' } },
          results.map((result, index) => h('li', {
            key: index, style: result.error ? styles.error : undefined,
          }, describe(result)))))
    }

    function usePanelData(busy) {
      const [state, setState] = useState({ status: 'loading', data: null, assets: null, error: null })
      const pending = useRef(null)
      const reload = useCallback(async (catalog) => {
        const request = new AbortController()
        pending.current?.abort()
        pending.current = request
        try {
          const [data, assets] = await Promise.all([
            apiGet('/state', request.signal),
            catalog ?? apiGet('/assets', request.signal),
          ])
          if (!request.signal.aborted) setState({ status: 'ready', data, assets, error: null })
        } catch (error) {
          if (!request.signal.aborted) {
            setState(prev => ({ ...prev, status: prev.data ? 'ready' : 'error', error: String(error.message || error) }))
          }
        } finally {
          if (pending.current === request) pending.current = null
        }
      }, [])
      useEffect(() => {
        void reload()
        return () => pending.current?.abort()
      }, [reload])
      useEffect(() => {
        if (busy) return
        const timer = setInterval(() => {
          if (!pending.current) void reload()
        }, 3000)
        return () => clearInterval(timer)
      }, [busy, reload])
      return { state, reload }
    }

    function DesktopPetPanel() {
      const [busy, setBusy] = useState(false)
      const { state, reload } = usePanelData(busy)
      const [draft, setDraft] = useState(null)
      const [notice, setNotice] = useState(null)
      const [batch, setBatch] = useState(null)
      const uploadRef = useRef(null)
      useEffect(() => () => uploadRef.current?.abort(), [])
      const [error, setError] = useState(null)
      const [expanded, setExpanded] = useState(null)
      const [confirmHost, setConfirmHost] = useState(false)
      const fileRef = useRef(null)

      useEffect(() => {
        if (state.status === 'ready' && state.data?.config && draft === null) {
          setDraft(JSON.parse(JSON.stringify(state.data.config)))
        }
      }, [state.status, state.data, draft])

      const assetList = useMemo(() => {
        return Object.entries(state.assets?.assets ?? {}).map(([id, asset]) => ({ ...asset, id }))
      }, [state.assets])

      const setField = (path, value) => {
        setDraft(prev => {
          if (prev === null) return prev
          const next = JSON.parse(JSON.stringify(prev))
          let cursor = next
          for (let i = 0; i < path.length - 1; i++) {
            if (cursor[path[i]] === undefined || cursor[path[i]] === null) cursor[path[i]] = {}
            cursor = cursor[path[i]]
          }
          cursor[path[path.length - 1]] = value
          return next
        })
        setNotice(null)
      }

      const save = async () => {
        if (draft === null) return
        setBusy(true)
        setError(null)
        try {
          const template = String(draft.openUrlTemplate ?? '').trim()
          const savedConfirm = template !== '' && draft.openUrlTemplateConfirmedHost === template
          await apiPost('/config', {
            config: draft,
            templateHostConfirmed: confirmHost || savedConfirm,
          })
          setConfirmHost(false)
          setNotice(t('action.saved'))
          await reload()
        } catch (err) {
          setError(`${t('err.saved')}: ${String(err.message || err)}`)
        } finally {
          setBusy(false)
        }
      }

      const uploadMany = async (input) => {
        if (busy || !input.files?.length) return
        setNotice(null)
        setError(null)
        if (input.files.length > MAX_UPLOAD_FILES) {
          input.value = ''
          setBatch({ tooMany: true })
          return
        }
        const files = Array.from(input.files)
        input.value = ''
        const controller = new AbortController()
        uploadRef.current = controller
        const results = []
        const total = files.length
        setBusy(true)
        setBatch({ done: 0, total })
        let catalog
        try {
          // Keep one file in flight. Each successful POST includes the current catalog.
          for (const file of files) {
            let response
            try {
              const form = new FormData()
              form.append('file', file, file.name)
              response = await fetch(resolveApi(API + '/assets/upload'), {
                method: 'POST',
                headers: { 'x-desktop-pet': '1' },
                body: form,
                signal: controller.signal,
              })
              const body = await readJson(response)
              if (typeof body.duplicate !== 'boolean') throw new Error(t('err.uploadResponse'))
              results.push({ name: file.name, status: body.duplicate ? 'existing' : 'uploaded' })
              catalog = body
            } catch (err) {
              if (controller.signal.aborted) return
              // A lost response does not imply the server discarded the file.
              const rejected = response?.status >= 400 && response.status < 500
              results.push({
                name: file.name, status: rejected ? 'rejected' : 'unconfirmed',
                error: String(err.message || err),
              })
              if (!rejected) catalog = undefined
            }
            if (controller.signal.aborted) return
            setBatch({ done: results.length, total })
          }
          setBatch({ results })
          await reload(catalog)
        } finally {
          uploadRef.current = null
          if (!controller.signal.aborted) setBusy(false)
        }
      }

      const deleteAsset = async (id) => {
        setBusy(true)
        setError(null)
        try {
          const body = await apiPost('/assets/delete', { id })
          await reload(body)
        } catch (err) {
          setError(String(err.message || err))
        } finally {
          setBusy(false)
        }
      }

      const updateBinding = (type, updater) => {
        setDraft(prev => {
          if (prev === null) return prev
          const next = JSON.parse(JSON.stringify(prev))
          next.bindings = next.bindings ?? {}
          const binding = next.bindings[type] ?? { assets: [], pick: 'random', animation: { kind: 'static' } }
          next.bindings[type] = updater(binding)
          return next
        })
        setNotice(null)
      }

      const test = async (type) => {
        setError(null)
        try {
          await apiPost('/test', { type })
          await reload()
        } catch (err) {
          setError(String(err.message || err))
        }
      }

      const retryOverlay = async () => {
        setError(null)
        try {
          await apiPost('/retry', {})
          await reload()
        } catch (err) {
          setError(String(err.message || err))
        }
      }

      const hideSignal = async (signal) => {
        setError(null)
        try {
          await apiPost('/signals/hide', { id: signal.id, minutes: 10 })
          await reload()
        } catch (err) {
          setError(String(err.message || err))
        }
      }

      const clearSignal = async (signal) => {
        setError(null)
        try {
          await apiPost('/signals/clear', { id: signal.id })
          await reload()
        } catch (err) {
          setError(String(err.message || err))
        }
      }

      if (state.status === 'loading' || draft === null) {
        return h('div', { style: styles.root }, h('div', null, t('label.loading')))
      }
      if (state.status === 'error') {
        return h('div', { style: styles.root },
          h(ErrorLine, { text: `${t('err.load')}: ${state.error ?? ''}` }),
          h('button', { style: styles.button, onClick: () => reload() }, t('label.retry')))
      }

      const status = state.data?.status ?? 'stopped'
      const activeSignals = state.data?.signals?.active ?? []
      const hasRealShow = state.data?.signals?.current !== null && state.data?.testActive !== true

      const generalSection = h(Section, { title: t('section.general') },
        h(Field, { label: t('field.enabled') },
          h(Checkbox, { checked: draft.enabled, onChange: v => setField(['enabled'], v) })),
        h(Field, { label: t('field.prestart') },
          h(Checkbox, { checked: draft.prestart, onChange: v => setField(['prestart'], v) })),
        h(Field, { label: t('field.size') },
          h(NumberInput, { value: draft.size, min: 32, max: 512, onChange: v => setField(['size'], v) })),
        h(Field, { label: t('field.corner') },
          h(Select, {
            value: draft.corner,
            options: CORNERS.map(value => ({ value, label: t('corner.' + value) })),
            onChange: v => setField(['corner'], v),
          })),
        h(Field, { label: t('field.monitor') },
          h('input', {
            style: styles.input,
            value: draft.monitor ?? '',
            onChange: e => setField(['monitor'], e.target.value),
          })),
        h(Field, { label: t('field.margin') },
          h(NumberInput, { value: draft.margin, min: 0, max: 256, onChange: v => setField(['margin'], v) })))

      const behaviorSection = h(Section, { title: t('section.behavior') },
        h(Field, { label: t('field.suppressWhenFocused') },
          h(Checkbox, { checked: draft.suppressWhenFocused, onChange: v => setField(['suppressWhenFocused'], v) })),
        h(Field, { label: t('field.clickable') },
          h(Checkbox, { checked: draft.clickable, onChange: v => setField(['clickable'], v) })),
        h(Field, { label: t('field.dismissMode') },
          h(Select, {
            value: draft.dismiss?.mode ?? 'auto',
            options: MODES.map(value => ({ value, label: t('mode.' + value) })),
            onChange: v => setField(['dismiss', 'mode'], v),
          })),
        h(Field, { label: t('field.dismissSeconds') },
          h(NumberInput, {
            value: draft.dismiss?.seconds,
            min: 1,
            max: 300,
            onChange: v => setField(['dismiss', 'seconds'], v),
          })),
        h(Field, { label: t('field.throttleSeconds') },
          h(NumberInput, { value: draft.throttleSeconds, min: 0, max: 600, onChange: v => setField(['throttleSeconds'], v) })),
        h(Field, {
          label: t('field.blockingRotateSeconds'),
          hint: draft.blockingRotateSeconds === 0 ? t('hint.rotateZero') : undefined,
        }, h(NumberInput, { value: draft.blockingRotateSeconds, min: 0, max: 300, onChange: v => setField(['blockingRotateSeconds'], v) })),
        h(Field, { label: t('field.maxRepeats') },
          h(NumberInput, { value: draft.maxRepeats, min: 1, max: 10, onChange: v => setField(['maxRepeats'], v) })),
        h(Field, { label: t('field.queueTtlSeconds') },
          h(NumberInput, { value: draft.queueTtlSeconds, min: 5, max: 600, onChange: v => setField(['queueTtlSeconds'], v) })),
        h(Field, { label: t('field.queueMaxLength') },
          h(NumberInput, { value: draft.queueMaxLength, min: 1, max: 128, onChange: v => setField(['queueMaxLength'], v) })),
        h(Field, {
          label: t('field.restoreMax'),
          hint: draft.restoreMax === 0 ? t('hint.restoreZero') : undefined,
        }, h(NumberInput, { value: draft.restoreMax, min: 0, max: 100, onChange: v => setField(['restoreMax'], v) })),
        h(Field, { label: t('field.starvationSeconds') },
          h(NumberInput, { value: draft.starvationSeconds, min: 0, max: 300, onChange: v => setField(['starvationSeconds'], v) })),
        h(Field, { label: t('field.clickAck') },
          h(Checkbox, { checked: draft.clickAck, onChange: v => setField(['clickAck'], v) })),
        h(Field, { label: t('field.openUrlTemplate') },
          h('input', {
            style: { ...styles.input, minWidth: '260px' },
            value: draft.openUrlTemplate ?? '',
            placeholder: 'https://dsh.example/session/{sessionId}',
            onChange: e => {
              setConfirmHost(false)
              setField(['openUrlTemplate'], e.target.value)
            },
          })),
        needsHostConfirm(draft.openUrlTemplate ?? '')
          ? h('label', { style: { ...styles.row, justifyContent: 'flex-start', fontSize: '12px' } },
            h('input', {
              type: 'checkbox',
              checked: confirmHost || draft.openUrlTemplateConfirmedHost === String(draft.openUrlTemplate ?? '').trim(),
              onChange: e => setConfirmHost(e.target.checked),
            }),
            `${t('field.confirmHost')}: ${templateHost(draft.openUrlTemplate ?? '')}`)
          : null,
        h(Field, { label: t('field.restartBackoff') },
          h('input', {
            style: { ...styles.input, minWidth: '180px' },
            value: Array.isArray(draft.restartBackoff) ? draft.restartBackoff.join(', ') : '',
            onChange: e => {
              const list = e.target.value
                .split(',')
                .map(item => item.trim())
                .filter(Boolean)
                .map(Number)
                .filter(Number.isFinite)
              setField(['restartBackoff'], list)
            },
          })))

      const assetCards = assetList.map(asset => h('div', {
        key: asset.id,
        style: { display: 'flex', flexDirection: 'column', gap: '4px' },
      },
      h(AssetThumb, { src: asset.url, alt: asset.name || asset.id }),
      h('span', { style: styles.badge }, asset.name || asset.id.slice(0, 12)),
      h('span', { style: styles.badge }, `${asset.width}×${asset.height}${asset.frames > 1 ? ' ×' + asset.frames : ''}`),
      h('button', { style: styles.button, disabled: busy, onClick: () => deleteAsset(asset.id) }, t('action.delete'))))

      const imagesSection = h(Section, { title: t('section.images') },
        h('div', { style: styles.row },
          h('span', { style: styles.label }, t('label.assets')),
          h('div', null,
            h('input', {
              ref: fileRef,
              type: 'file',
              accept: 'image/png,image/jpeg,image/gif',
              style: { display: 'none' },
              multiple: true,
              onChange: e => uploadMany(e.currentTarget),
            }),
            h('button', {
              style: { ...styles.button, ...(busy ? styles.buttonDisabled : {}) },
              disabled: busy,
              onClick: () => fileRef.current?.click(),
            }, t('action.upload')))),
        h(UploadStatus, { batch }),
        assetList.length === 0
          ? h('span', { style: styles.hint }, t('label.assetsEmpty'))
          : h('div', { style: styles.grid }, assetCards))

      const bindingRows = SIGNALS.map(type => {
        const binding = draft.bindings?.[type] ?? { assets: [], pick: 'random', animation: { kind: 'static' } }
        const animation = binding.animation ?? { kind: 'static' }
        const isExpanded = expanded === type
        const controls = isExpanded
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
            h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px' } },
              assetList.map(asset => h('label', {
                key: asset.id,
                style: { display: 'flex', alignItems: 'center', gap: '4px', fontSize: '12px' },
              },
              h('input', {
                type: 'checkbox',
                checked: binding.assets.includes(asset.id),
                onChange: e => updateBinding(type, b => ({
                  ...b,
                  assets: e.target.checked
                    ? [...b.assets, asset.id]
                    : b.assets.filter(id => id !== asset.id),
                })),
              }),
              asset.name || asset.id.slice(0, 10)))),
            h('div', { style: styles.row },
              h('span', { style: styles.label }, t('label.animation')),
              h(Select, {
                value: animation.kind,
                options: KINDS.map(value => ({ value, label: t('kind.' + value) })),
                onChange: value => updateBinding(type, b => ({
                  ...b,
                  animation: value === 'sprite'
                    ? { kind: 'sprite', frameWidth: 64, frameHeight: 64, frameCount: 4, fps: 8 }
                    : { kind: value },
                })),
              })),
            animation.kind === 'sprite'
              ? h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
                ['frameWidth', 'frameHeight', 'frameCount', 'fps'].map(key => h('label', {
                  key,
                  style: { display: 'flex', gap: '4px', alignItems: 'center', fontSize: '12px' },
                },
                key,
                h(NumberInput, {
                  value: animation[key],
                  min: 1,
                  max: key === 'fps' ? 60 : key === 'frameCount' ? 300 : 4096,
                  onChange: v => updateBinding(type, b => ({
                    ...b,
                    animation: { ...b.animation, [key]: v },
                  })),
                }))))
              : null)
          : null
        return h('div', {
          key: type,
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: '6px',
            padding: '6px 0',
            borderTop: '1px dashed var(--dsw-alias-border, rgba(127,127,127,.25))',
          },
        },
        h('div', { style: styles.row },
          h('button', {
            style: { ...styles.button, fontWeight: 600 },
            onClick: () => setExpanded(isExpanded ? null : type),
          }, `${isExpanded ? '▾' : '▸'} ${t('type.' + type)}`),
          h('span', { style: styles.hint },
            binding.assets.length === 0 ? t('label.placeholder') : `${binding.assets.length} шт.`),
          h(Select, {
            value: binding.pick,
            options: PICKS.map(value => ({ value, label: t('pick.' + value) })),
            onChange: value => updateBinding(type, b => ({ ...b, pick: value })),
          })),
        controls)
      })

      const bindingsSection = h(Section, { title: t('label.bindings') }, bindingRows)

      const signalRows = activeSignals.map(signal => h('div', {
        key: signal.id,
        style: styles.signalRow,
      },
      h('div', { style: { display: 'flex', flexDirection: 'column', minWidth: 0 } },
        h('span', null, `${t('type.' + signal.type)} — ${signal.sessionTitle || signal.sessionId}`),
        h('span', { style: styles.hint },
          `${signal.sessionId}${signal.shown ? ' · ' + t('stage.showing') : ''}${signal.suppressed ? ' · ' + t('stage.suppressed') : ''}`)),
      h('div', { style: { display: 'flex', gap: '6px' } },
        h('button', { style: styles.button, onClick: () => hideSignal(signal) }, t('action.hide')),
        h('button', { style: styles.button, onClick: () => clearSignal(signal) }, t('action.clear')))))

      const checkSection = h(Section, { title: t('section.check') },
        h('div', { style: styles.row },
          h('span', { style: styles.label }, t('label.status')),
          h('strong', null, status)),
        h('div', { style: styles.row },
          h('span', { style: styles.label }, t('action.test')),
          h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
            SIGNALS.map(type => h('button', {
              key: type,
              style: { ...styles.button, ...(hasRealShow || busy ? styles.buttonDisabled : {}) },
              disabled: hasRealShow || busy,
              title: hasRealShow ? t('err.testActive') : undefined,
              onClick: () => test(type),
            }, t('type.' + type))))),
        h('div', { style: styles.row },
          h('span', { style: styles.label }, t('action.retry')),
          h('button', { style: styles.button, disabled: busy, onClick: retryOverlay }, t('action.retry'))),
        h('div', { style: { marginTop: '6px' } },
          h('strong', { style: styles.title }, t('label.activeSignals')),
          activeSignals.length === 0
            ? h('div', { style: styles.hint }, t('label.noSignals'))
            : signalRows))

      return h('fieldset', { disabled: busy, style: { ...styles.root, border: 0, margin: 0, minWidth: 0 } },
        h('div', { style: styles.row },
          h('strong', null, t('entry.label')),
          h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
            notice ? h('span', { style: styles.hint }, notice) : null,
            h('button', {
              style: { ...styles.button, ...(busy ? styles.buttonDisabled : {}) },
              disabled: busy,
              onClick: save,
            }, t('action.save')))),
        h(ErrorLine, { text: error }),
        h(ErrorLine, { text: state.error ? `${t('err.load')}: ${state.error}` : null }),
        state.data?.error ? h(ErrorLine, { text: `${t('label.error')}: ${state.data.error}` }) : null,
        generalSection,
        behaviorSection,
        imagesSection,
        bindingsSection,
        checkSection)
    }

    function Icon(props) {
      const size = props.size ?? 16
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': true },
        h('rect', { x: 4, y: 6, width: 16, height: 13, rx: 6, fill: 'currentColor', opacity: 0.9 }),
        h('rect', { x: 2, y: 9, width: 3.5, height: 8, rx: 1.5, fill: 'currentColor' }),
        h('rect', { x: 18.5, y: 9, width: 3.5, height: 8, rx: 1.5, fill: 'currentColor' }),
        h('circle', { cx: 9, cy: 12, r: 1.4, fill: 'var(--dsw-alias-bg, #111)' }),
        h('circle', { cx: 15, cy: 12, r: 1.4, fill: 'var(--dsw-alias-bg, #111)' }))
    }

    /** Presence lives on every page, not only inside the settings section. */
    function startPresence(ctx) {
      const clientId = globalThis.crypto?.randomUUID?.() ?? `pet-${Date.now()}-${Math.random()}`
      let seq = 0
      let timer = null
      let disposed = false
      let currentSessionId = null
      const readView = () => {
        try {
          const layout = ctx.get('layout')
          const info = layout?.panelInfo?.getSnapshot?.()
          // Presence is only for the session the Conversation view is showing.
          return info?.activePanelId ?? null
        } catch {
          return null
        }
      }
      const send = (visible, focused) => {
        if (disposed) return
        seq += 1
        try {
          fetch(resolveApi('/api/desktop-pet/presence'), {
            method: 'POST',
            keepalive: true,
            headers: { 'content-type': 'application/json', 'x-desktop-pet': '1' },
            body: JSON.stringify({
              clientId,
              seq,
              sessionId: currentSessionId ?? '',
              visible,
              focused,
            }),
          }).catch(() => {})
        } catch {}
      }
      const heartbeat = () => {
        if (disposed) return
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          send(false, false)
          return
        }
        send(true, typeof document === 'undefined' ? true : document.hasFocus())
      }
      // The visible session comes from the Conversations view's retained main
      // session; when layout reports a different active panel, nothing is
      // visible as a conversation and presence is not suppressed.
      const resolveSession = () => {
        try {
          const sessions = ctx.get('sessions')
          const info = readView()
          if (info !== null && info !== undefined) return null
          const snapshot = sessions?.list?.getSnapshot?.()
          const rows = Object.values(snapshot?.byId ?? {})
          const visible = rows.filter(row => {
            const retained = sessions.retainInfo(row.id)?.getSnapshot?.()
            return (retained?.retainedBy?.mainView ?? 0) > 0
          })
          if (visible.length !== 1) return null
          return visible[0].id
        } catch {
          return null
        }
      }
      const onLayout = () => {
        const next = resolveSession()
        currentSessionId = next
        heartbeat()
      }
      void onLayout
      // Contract: the retainedBy source for the Conversations main view is
      // `mainView` in ISessions.retainInfo. Polling keeps this independent of
      // React internals and of whether the settings panel is open.
      const sessionTimer = setInterval(() => {
        const next = resolveSession()
        if (next !== currentSessionId) {
          currentSessionId = next
          heartbeat()
        }
      }, 1000)
      timer = setInterval(heartbeat, 5000)
      const onVisibility = () => heartbeat()
      const onFocus = () => heartbeat()
      const onBlur = () => heartbeat()
      const onPageHide = () => send(false, false)
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisibility)
        window.addEventListener('focus', onFocus)
        window.addEventListener('blur', onBlur)
        window.addEventListener('pagehide', onPageHide)
      }
      currentSessionId = resolveSession()
      heartbeat()
      return () => {
        disposed = true
        clearInterval(timer)
        clearInterval(sessionTimer)
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', onVisibility)
          window.removeEventListener('focus', onFocus)
          window.removeEventListener('blur', onBlur)
          window.removeEventListener('pagehide', onPageHide)
        }
      }
    }

    return {
      inject: ['slots', 'locale', 'sessions', 'layout'],
      apply(ctx) {
        ctx.effect(() => {
          try {
            const locale = ctx.get('locale')
            if (locale?.register) {
              locale.register('desktop-pet', { en: EN, ru: RU })
              t = locale.bind('desktop-pet')
            }
          } catch (error) {
            console.error('[desktop-pet] locale registration failed', error)
          }
          return () => {}
        }, 'desktop-pet: locale')
        ctx.effect(() => {
          try {
            return ctx.slots.inject('settings.section', () => ctx.slots.register({
              name: 'settings.section',
              id: 'desktop-pet',
              order: 40,
              label: () => t('entry.label'),
              locale: 'desktop-pet',
              inject: () => ({}),
            }, DesktopPetPanel))
          } catch (error) {
            console.error('[desktop-pet] settings section registration failed', error)
            return () => {}
          }
        }, 'desktop-pet: settings section')
        ctx.effect(() => {
          try {
            return ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
              name: 'settings.section.icon',
              id: 'desktop-pet',
              order: 0,
              inject: () => ({}),
            }, Icon))
          } catch {
            return () => {}
          }
        }, 'desktop-pet: settings icon')
        ctx.effect(() => startPresence(ctx), 'desktop-pet: presence')
      },
    }
  },
})
