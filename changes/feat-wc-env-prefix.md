### Изменено — может сломать скрипты

- **Переменные `MAX_*` переименованы в `WCMAX_*`.** С этой версии max читает только имена с `WCMAX_`
  (`WCMAX_PROFILE`, `WCMAX_CONFIG_DIR`, `WCMAX_STATE_DIR`, `WCMAX_CACHE_DIR`, `WCMAX_TOKEN`, `WCMAX_BOT_TOKEN`,
  `WCMAX_BROWSER`, `WCMAX_TIMEOUT`, `WCMAX_READ_ONLY`, `WCMAX_NO_UPDATE_CHECK`, `WCMAX_REQUESTS_PER_MINUTE`,
  `WCMAX_CAS_API_KEY`, `WCMAX_MODELS_*`, `WCMAX_EMBEDDING_*`); старые `MAX_*` больше ничего не делают. Переименуйте их
  в профиле оболочки, скриптах, заданиях cron и юнитах systemd. Сохранённые расписания продолжают работать. Если вы
  ставили фоновую службу командой `server install`, запустите её ещё раз и перезапустите работающие `serve` и
  `mcp serve`.
