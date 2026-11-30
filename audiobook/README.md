# Audiobook — Markdown → rozdziały MP3

Wspólne narzędzie dla repozytoriów Simeon i Pickering. Wejście `chapters/*.md` (kolejność alfabetyczna) i opcjonalne `metadata.yml`. Pandoc usuwa składnię Markdown i komentarze; przypisy domyślnie są pomijane. Każdy silnik ma oddzielny katalog wynikowy.

## Budowanie i uruchamianie

Z katalogu głównego pdf-compare:

```sh
podman build --target core -t audiobook:core audiobook
mkdir -p "$HOME/Downloads/Simeon-audio"
podman run --rm --userns=keep-id \
  -v "$HOME/Downloads/Simeon:/book:ro" \
  -v "$HOME/Downloads/Simeon-audio:/out" \
  audiobook:core --engines edge --cache-only
```

Jeśli używasz Docker w WSL, zamień podman na docker i usuń --userns=keep-id.
**Użyj tego samego katalogu /out co w poprzednim generatorze.** Cache w `.parts/` zachowuje stary format (version 2, identyczne klucze). Tryb --cache-only nie wywołuje TTS nawet przy braku fragmentów; kończy się błędem, ale kompletne wcześniejsze rozdziały pozostają. Jeśli brakuje cache, usuń --cache-only: generator dogra tylko brakujące fragmenty. Zachowaj te same opcje głosu, tempa, przypisów, chunk-chars i pause. Sam pojedynczy stary MP3 nie wystarcza do odtworzenia dokładnych granic rozdziałów.

Wynik np. `charles-simeon-edge-chapters/001-chapter-01-przedmowa.mp3`, `002-chapter-02-rozdzial-01-rodzina-i-szkola.mp3`. Numer jest kolejnością odtwarzania, nie numerem rozdziału drukowanego; ID3 zawiera tytuł z numerem, album, autora i numer ścieżki. Każdy plik ma maks. 49 MB dziesiętnych (poniżej progu ostrzeżenia GitHub 50 MiB); przy długim rozdziale powstają numerowane części -part-001 itd. --max-mb 99 pozwala na większe pliki. Nie wrzucaj do Git .parts/, .models/ ani starego pojedynczego MP3.

## Silniki

| Silnik | Wymagania |
|---|---|
| edge | Internet, nieoficjalna usługa Edge; brak gwarantowanej puli ani SLA. Domyślna przerwa 1 s między nowymi żądaniami. |
| piper | CPU, jednorazowe pobranie modelu; później offline. Sprawdź licencję głosu. |
| azure | AZURE_SPEECH_KEY, AZURE_SPEECH_REGION; użyj zasobu F0. |
| gemini | GEMINI_API_KEY lub GOOGLE_API_KEY, model gemini-3.8-flash-tts; sprawdź darmową pulę. |
| chatterbox | Osobny ciężki obraz (PyTorch); zalecane x86_64 i wydajny GPU. |

```sh
podman build --target chatterbox -t audiobook:chatterbox audiobook
```

Użyj --engines all lub listy np. --engines edge,piper. Próbka: --sample-chars 800. Głos Edge/Azure: --ms-voice pl-PL-MarekNeural, --ms-rate=-5%. Azure i Gemini wymagają kluczy, np. --env-file /ścieżka/.env (przed nazwą obrazu); nigdy nie commituj kluczy. Na płatnym koncie opłaty są możliwe. Przy HTTP 429 w Azure/Gemini generator zatrzymuje silnik zamiast wielokrotnie próbować. Edge ponawia przejściowe błędy z rosnącą przerwą. Nie zakładaj, że Edge pozwoli na dowolną liczbę żądań; preferuj cache.

## Diagnostyka

Zobacz `*-summary.json` w /out: status ok/failed/skipped, przyczyna pominięcia lub błąd ze stderr. Logi podczas uruchomienia można zapisać przez `2>&1 | tee audiobook.log`. Przy --engines all brak kluczy lub ciężkiego obrazu powoduje SKIP; przy jawnie wybranym niedostępnym silniku kod wyjścia jest niezerowy. Gotowe pliki pozostają po awarii. Nie uruchamiaj równocześnie dwóch procesów z tym samym /out i książką.

Testy bez usług: `python -m unittest discover -s audiobook/tests -v` z zainstalowanymi ffmpeg i zależnościami Python (PyYAML, requests).

Przed publiczną dystrybucją sprawdź warunki usług i licencje głosów. Kod nie gwarantuje dostępności usług ani zgodności wygenerowanego głosu z pełnym tekstem.
