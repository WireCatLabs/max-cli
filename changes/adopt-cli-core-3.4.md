### Безопасность

- **Поиск по смыслу больше не даёт ONNX Runtime отправлять данные в Microsoft** (cli-core 3.4.0, была 3.3.0). ONNX
  Runtime от Microsoft запускает модели смысла, когда `max models download` её скачал. Телеметрия в ней включена по
  умолчанию: на Linux и macOS она хранила идентификатор устройства и очередь событий в
  `~/.cache/Microsoft/DeveloperTools/.onnxruntime/` (macOS:
  `~/Library/Application Support/Microsoft/DeveloperTools/.onnxruntime/`) и отправляла события использования в
  Microsoft. Теперь max выключает её до загрузки библиотеки. Папка, созданная до этого выпуска, остаётся, пока вы её
  не удалите. Замеры до и после в
  [cli-testing](https://github.com/WireCatLabs/cli-testing/blob/main/performance/search/onnx-telemetry/README.md).
