# Politique de sécurité / Security Policy

## Signaler une vulnérabilité / Reporting a Vulnerability

Merci de **ne pas** ouvrir de ticket public. Utilisez les **GitHub Security Advisories** privées du dépôt.
Indiquez : version, description, étapes de reproduction, impact. **N'incluez jamais de données bancaires réelles, tokens ou clés privées.**

Please **do not** open a public issue. Use the repository's private **GitHub Security Advisories**.
Include: version, description, reproduction steps, and impact. **Never include real banking data, tokens, or private keys.**

## Engagements / Commitments

- Accusé de réception sous 7 jours.
- Les failles critiques (accès à des tokens, des clés ou des données bancaires) sont traitées en priorité, avec un correctif et une note de version dédiée.
- Seule la dernière version publiée reçoit des correctifs de sécurité.

## Périmètre / Scope

- **Inclus** : la synchronisation bancaire (service `banking-sidecar`), la gestion des clés et des tokens, et la configuration Docker/Nginx fournie.
- **Hors périmètre** : la sécurité du serveur de l'utilisateur, du prestataire Enable Banking et des banques.
