# SEO Audit Service (URL → SEO checks → красивый отчет)

Мини‑сервис: вводите URL сайта, он краулит страницы (по умолчанию до 20), проверяет базовые SEO/технические факторы и отдает:
- интерактивный отчет в браузере
- выгрузку **HTML‑отчета**
- выгрузку **PDF‑отчета**

## Что проверяется (MVP)
- Доступность главной, HTTPS, HSTS, X‑Robots‑Tag
- robots.txt: наличие, Disallow-all, Sitemap директива
- sitemap.xml: обнаружение (из robots или /sitemap.xml), парсинг URL count
- On‑page по страницам: Title/Description, H1, canonical, viewport, lang, meta robots
- Дубликаты Title/Description
- Структурированные данные (наличие JSON‑LD)
- Выборочная проверка внутренних ссылок на 4xx/5xx (лимит)

## Запуск локально
1) Установите зависимости:
```bash
npm i
```
2) Запустите:
```bash
npm run dev
```
3) Откройте URL, который покажет Netlify CLI (обычно http://localhost:8888)

## Деплой на Netlify
- Самый простой путь: залить репозиторий на GitHub → Import на Netlify.
- Publish directory: `public`
- Functions directory: `netlify/functions`

## Важно
- В функциях есть базовая защита от SSRF (блокируются приватные IP/локалхост).
- Краулинг ограничен по количеству страниц и ссылок, чтобы укладываться в лимиты функций.

---
Сделано как стартовая версия. Дальше можно добавить Lighthouse/PageSpeed API, скриншоты, GA/GSC интеграции и т.д.
