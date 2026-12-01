import { useState, useMemo } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import {
  Landmark,
  RefreshCw,
  Trash2,
  ShieldCheck,
  AlertTriangle,
  CheckCircle2,
  Link2,
  Calendar,
} from 'lucide-react'
import {
  getBankingStatus,
  listBankInstitutions,
  listBankConnections,
  startBankConnection,
  triggerBankSync,
  updateBankAccount,
  disconnectBankConnection,
  resolveDedupSuggestion,
  type BankConnectionItem,
} from '@/lib/banking/api'
import { useTransactions, QUERY_KEYS } from '@/lib/queries'
import { useTranslation } from '@/i18n'
import { formatCurrency } from '@/lib/utils'

const COUNTRIES = [
  { code: 'FR', label: 'France (FR)' },
  { code: 'BE', label: 'Belgique (BE)' },
  { code: 'FI', label: 'Finland / Sandbox (FI)' },
  { code: 'DE', label: 'Deutschland (DE)' },
  { code: 'ES', label: 'España (ES)' },
  { code: 'IT', label: 'Italia (IT)' },
  { code: 'NL', label: 'Nederland (NL)' },
]

export default function BankingSettingsManager() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [searchParams] = useSearchParams()
  const callbackStatus = searchParams.get('status')

  const [country, setCountry] = useState('FR')
  const [selectedBankId, setSelectedBankId] = useState('')
  const [isConnecting, setIsConnecting] = useState(false)
  const [isSyncing, setIsSyncing] = useState(false)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const [disconnectTarget, setDisconnectTarget] = useState<BankConnectionItem | null>(null)
  const [purgeOnDisconnect, setPurgeOnDisconnect] = useState(false)
  const [isDisconnecting, setIsDisconnecting] = useState(false)

  const { data: status, isLoading: loadingStatus } = useQuery({
    queryKey: ['banking-status'],
    queryFn: getBankingStatus,
    retry: false,
  })

  const { data: institutions = [], isLoading: loadingInstitutions } = useQuery({
    queryKey: ['banking-aspsps', country],
    queryFn: () => listBankInstitutions(country),
    enabled: Boolean(status?.enabled),
    retry: false,
  })

  const { data: connections = [], isLoading: loadingConnections } = useQuery({
    queryKey: ['banking-connections'],
    queryFn: listBankConnections,
    enabled: Boolean(status?.enabled),
    retry: false,
  })

  const { data: transactions = [] } = useTransactions()
  const suggestedDuplicates = useMemo(
    () => transactions.filter((tx) => tx.dedup_state === 'suggested'),
    [transactions],
  )

  const handleConnect = async () => {
    const inst = institutions.find((i) => i.id === selectedBankId)
    if (!inst) return
    setIsConnecting(true)
    setErrorMsg(null)
    try {
      const { authorizationUrl } = await startBankConnection({
        institutionName: inst.name,
        country: inst.country,
        maxConsentValiditySeconds: inst.maximumConsentValiditySeconds,
      })
      window.location.assign(authorizationUrl)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Connection failed')
      setIsConnecting(false)
    }
  }

  const handleSyncNow = async () => {
    setIsSyncing(true)
    setFeedback(null)
    setErrorMsg(null)
    try {
      const res = await triggerBankSync()
      setFeedback(
        t('banking.syncDone', {
          inserted: res.inserted,
          suggested: res.suggestedDuplicates,
        }),
      )
      if (res.errors.length > 0) {
        setErrorMsg(res.errors.join(' · '))
      }
      await queryClient.invalidateQueries({ queryKey: ['banking-connections'] })
      await queryClient.invalidateQueries({ queryKey: QUERY_KEYS.transactions })
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Sync failed')
    } finally {
      setIsSyncing(false)
    }
  }

  const handleToggleAccountSync = async (accountId: string, syncEnabled: boolean) => {
    await updateBankAccount(accountId, { sync_enabled: syncEnabled })
    await queryClient.invalidateQueries({ queryKey: ['banking-connections'] })
  }

  const handleUpdateImportFrom = async (accountId: string, importFrom: string) => {
    await updateBankAccount(accountId, { import_from: importFrom })
    await queryClient.invalidateQueries({ queryKey: ['banking-connections'] })
  }

  const handleConfirmDisconnect = async () => {
    if (!disconnectTarget) return
    setIsDisconnecting(true)
    setErrorMsg(null)
    try {
      await disconnectBankConnection(disconnectTarget.id, purgeOnDisconnect)
      setDisconnectTarget(null)
      setPurgeOnDisconnect(false)
      await queryClient.invalidateQueries({ queryKey: ['banking-connections'] })
      await queryClient.invalidateQueries({ queryKey: QUERY_KEYS.transactions })
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Disconnect failed')
    } finally {
      setIsDisconnecting(false)
    }
  }

  const handleResolveDedup = async (txId: string, action: 'merge' | 'keep_both') => {
    await resolveDedupSuggestion(txId, action)
    await queryClient.invalidateQueries({ queryKey: QUERY_KEYS.transactions })
  }

  const statusBadge = (st: BankConnectionItem['status']) => {
    switch (st) {
      case 'active':
        return (
          <span className="px-2 py-0.5 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
            {t('banking.statusActive')}
          </span>
        )
      case 'expiring':
        return (
          <span className="px-2 py-0.5 rounded-full text-xs font-semibold bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300">
            {t('banking.statusExpiring')}
          </span>
        )
      case 'expired':
        return (
          <span className="px-2 py-0.5 rounded-full text-xs font-semibold bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300">
            {t('banking.statusExpired')}
          </span>
        )
      case 'error':
        return (
          <span className="px-2 py-0.5 rounded-full text-xs font-semibold bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300">
            {t('banking.statusError')}
          </span>
        )
      default:
        return (
          <span className="px-2 py-0.5 rounded-full text-xs font-semibold bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300">
            {t('banking.statusRevoked')}
          </span>
        )
    }
  }

  if (loadingStatus) {
    return (
      <div className="card p-6 text-sm text-gray-500 dark:text-gray-400">
        {t('common.loading')}
      </div>
    )
  }

  if (!status?.enabled) {
    return (
      <div className="card p-6 space-y-3">
        <div className="flex items-center gap-3">
          <div className="p-2.5 rounded-xl bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300">
            <Landmark className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base font-semibold text-gray-900 dark:text-white">
              {t('banking.disabledTitle')}
            </h2>
            <p className="text-sm text-gray-500 dark:text-gray-400">
              {t('banking.disabledDesc')}
            </p>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      {callbackStatus === 'connected' && (
        <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 text-sm flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{t('banking.connectedToast')}</span>
        </div>
      )}
      {callbackStatus === 'error' && (
        <div className="p-3.5 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 text-red-800 dark:text-red-200 text-sm flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{t('banking.errorToast')}</span>
        </div>
      )}
      {feedback && (
        <div className="p-3.5 rounded-xl bg-primary-50 dark:bg-primary-950/40 border border-primary-200 dark:border-primary-800 text-primary-800 dark:text-primary-200 text-sm">
          {feedback}
        </div>
      )}
      {errorMsg && (
        <div className="p-3.5 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 text-red-800 dark:text-red-200 text-sm">
          {errorMsg}
        </div>
      )}

      {/* Connect new bank */}
      <div className="card p-6 space-y-4">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-xl bg-primary-50 dark:bg-primary-950/50 text-primary-600 dark:text-primary-400">
              <Landmark className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-gray-900 dark:text-white">
                {t('banking.title')}
              </h2>
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {t('banking.subtitle')}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleSyncNow}
            disabled={isSyncing || connections.length === 0}
            className="btn-secondary text-xs py-2 px-3.5 flex items-center gap-2 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
            <span>{isSyncing ? t('banking.syncing') : t('banking.syncNowBtn')}</span>
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2">
          <div>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-300 mb-1">
              {t('banking.countryLabel')}
            </label>
            <select
              className="input text-sm"
              value={country}
              onChange={(e) => {
                setCountry(e.target.value)
                setSelectedBankId('')
              }}
            >
              {COUNTRIES.map((c) => (
                <option key={c.code} value={c.code}>
                  {c.label}
                </option>
              ))}
            </select>
          </div>

          <div className="sm:col-span-2">
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-300 mb-1">
              {t('banking.bankLabel')}
            </label>
            <div className="flex gap-2">
              <select
                className="input text-sm flex-1"
                value={selectedBankId}
                onChange={(e) => setSelectedBankId(e.target.value)}
                disabled={loadingInstitutions}
              >
                <option value="">{t('banking.bankPlaceholder')}</option>
                {institutions.map((inst) => (
                  <option key={inst.id} value={inst.id}>
                    {inst.name} ({inst.country})
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={handleConnect}
                disabled={!selectedBankId || isConnecting}
                className="btn-primary text-xs px-4 py-2 flex items-center gap-1.5 shrink-0 disabled:opacity-50"
              >
                <Link2 className="w-3.5 h-3.5" />
                <span>{t('banking.connectBtn')}</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Connected banks & diagnostic */}
      <div className="card p-6 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-gray-900 dark:text-white flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-primary-500" />
            {t('banking.connectionsTitle')}
          </h3>
          {status.environment && (
            <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300">
              {status.environment}
            </span>
          )}
        </div>

        {loadingConnections ? (
          <p className="text-sm text-gray-500">{t('common.loading')}</p>
        ) : connections.length === 0 ? (
          <p className="text-sm text-gray-500 dark:text-gray-400">{t('banking.noConnections')}</p>
        ) : (
          <div className="space-y-4">
            {connections.map((conn) => (
              <div
                key={conn.id}
                className="p-4 rounded-xl border border-gray-200 dark:border-gray-800 bg-gray-50/50 dark:bg-gray-900/40 space-y-3"
              >
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-gray-900 dark:text-white">
                        {conn.institution_name}
                      </span>
                      {statusBadge(conn.status)}
                    </div>
                    <div className="text-xs text-gray-500 dark:text-gray-400 mt-1 flex flex-wrap gap-x-4 gap-y-1">
                      {conn.last_sync_at && (
                        <span>
                          {t('banking.lastSync')}: {new Date(conn.last_sync_at).toLocaleString()}
                        </span>
                      )}
                      {conn.consent_expires_at && (
                        <span>
                          {t('banking.consentExpires')}:{' '}
                          {new Date(conn.consent_expires_at).toLocaleDateString()}
                        </span>
                      )}
                    </div>
                    {conn.last_error && (
                      <p className="text-xs text-red-600 dark:text-red-400 mt-1">
                        {conn.last_error}
                      </p>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      setDisconnectTarget(conn)
                      setPurgeOnDisconnect(false)
                    }}
                    className="text-xs text-red-600 hover:text-red-700 dark:text-red-400 flex items-center gap-1 px-2.5 py-1.5 rounded-lg hover:bg-red-50 dark:hover:bg-red-950/40"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>{t('banking.disconnectBtn')}</span>
                  </button>
                </div>

                <div className="divide-y divide-gray-200 dark:divide-gray-800">
                  {conn.accounts.map((acc) => (
                    <div
                      key={acc.id}
                      className="py-2.5 flex items-center justify-between gap-3 flex-wrap text-xs"
                    >
                      <div className="flex items-center gap-2.5">
                        <input
                          type="checkbox"
                          checked={acc.sync_enabled}
                          onChange={(e) => handleToggleAccountSync(acc.id, e.target.checked)}
                          className="rounded border-gray-300 text-primary-600 focus:ring-primary-500"
                        />
                        <div>
                          <span className="font-medium text-gray-900 dark:text-white">
                            {acc.label}
                          </span>
                          {acc.iban_masked && (
                            <span className="ml-2 font-mono text-gray-500">{acc.iban_masked}</span>
                          )}
                          <span className="ml-2 text-gray-400">
                            ({t('banking.quotaRemaining', { count: acc.quotaRemaining })})
                          </span>
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5">
                        <Calendar className="w-3.5 h-3.5 text-gray-400" />
                        <label className="text-gray-500">{t('banking.importFrom')}:</label>
                        <input
                          type="date"
                          value={acc.import_from ? acc.import_from.slice(0, 10) : ''}
                          onChange={(e) => handleUpdateImportFrom(acc.id, e.target.value)}
                          className="input text-xs py-1 px-2 w-auto"
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* CSV <-> Bank duplicate suggestions */}
      {suggestedDuplicates.length > 0 && (
        <div className="card p-6 space-y-3 border-amber-200 dark:border-amber-800">
          <h3 className="text-sm font-semibold text-amber-800 dark:text-amber-200 flex items-center gap-2">
            <AlertTriangle className="w-4 h-4" />
            {t('banking.dedupTitle', { count: suggestedDuplicates.length })}
          </h3>
          <div className="divide-y divide-gray-200 dark:divide-gray-800">
            {suggestedDuplicates.map((tx) => (
              <div
                key={tx.id}
                className="py-2.5 flex items-center justify-between gap-3 flex-wrap text-xs"
              >
                <div>
                  <span className="text-gray-500 mr-2">{tx.date}</span>
                  <span className="font-medium text-gray-900 dark:text-white">
                    {tx.libelle_operation || tx.libelle_simplifie}
                  </span>
                  <span className="ml-2 font-semibold">
                    {tx.debit > 0
                      ? `-${formatCurrency(tx.debit)}`
                      : `+${formatCurrency(tx.credit)}`}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleResolveDedup(tx.id, 'merge')}
                    className="px-2.5 py-1 rounded-lg bg-red-50 text-red-700 hover:bg-red-100 dark:bg-red-950/50 dark:text-red-300 font-medium"
                  >
                    {t('banking.dedupMerge')}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleResolveDedup(tx.id, 'keep_both')}
                    className="px-2.5 py-1 rounded-lg bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-200 font-medium"
                  >
                    {t('banking.dedupKeepBoth')}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Explicit shared-household disconnect confirmation modal */}
      {disconnectTarget && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-gray-900 rounded-2xl max-w-md w-full p-6 space-y-4 shadow-xl border border-gray-200 dark:border-gray-800">
            <h3 className="text-base font-bold text-gray-900 dark:text-white">
              {t('banking.disconnectTitle', { bank: disconnectTarget.institution_name })}
            </h3>
            <p className="text-sm text-gray-600 dark:text-gray-300">
              {t('banking.disconnectWarning')}
            </p>
            <label className="flex items-start gap-2.5 text-xs text-gray-700 dark:text-gray-300 cursor-pointer">
              <input
                type="checkbox"
                checked={purgeOnDisconnect}
                onChange={(e) => setPurgeOnDisconnect(e.target.checked)}
                className="mt-0.5 rounded border-gray-300 text-red-600 focus:ring-red-500"
              />
              <span>{t('banking.purgeCheckbox')}</span>
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setDisconnectTarget(null)}
                disabled={isDisconnecting}
                className="btn-secondary text-xs px-3.5 py-2"
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                onClick={handleConfirmDisconnect}
                disabled={isDisconnecting}
                className="px-3.5 py-2 rounded-xl text-xs font-semibold bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
              >
                {t('banking.disconnectBtn')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
