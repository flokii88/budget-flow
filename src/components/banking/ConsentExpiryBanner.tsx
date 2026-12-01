import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { AlertTriangle, Landmark } from 'lucide-react'
import { getBankingStatus, listBankConnections } from '@/lib/banking/api'
import { useTranslation } from '@/i18n'

export default function ConsentExpiryBanner() {
  const { t } = useTranslation()

  const { data: status } = useQuery({
    queryKey: ['banking-status'],
    queryFn: getBankingStatus,
    staleTime: 5 * 60 * 1000,
    retry: false,
  })

  const { data: connections = [] } = useQuery({
    queryKey: ['banking-connections'],
    queryFn: listBankConnections,
    enabled: Boolean(status?.enabled),
    staleTime: 5 * 60 * 1000,
    retry: false,
  })

  const alertConn = connections.find(
    (c) => c.status === 'expired' || c.status === 'expiring',
  )

  if (!status?.enabled || !alertConn) {
    return null
  }

  const isExpired = alertConn.status === 'expired'

  return (
    <div
      role="status"
      className={`mx-4 md:mx-6 lg:mx-8 mt-3 px-4 py-2.5 rounded-xl border flex items-center justify-between gap-3 text-sm ${
        isExpired
          ? 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800 text-red-800 dark:text-red-200'
          : 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200'
      }`}
    >
      <div className="flex items-center gap-2.5 min-w-0">
        {isExpired ? (
          <AlertTriangle className="w-4 h-4 shrink-0" />
        ) : (
          <Landmark className="w-4 h-4 shrink-0" />
        )}
        <span className="truncate">
          {isExpired
            ? t('banking.bannerExpired', { bank: alertConn.institution_name })
            : t('banking.bannerExpiring', { bank: alertConn.institution_name })}
        </span>
      </div>
      <Link
        to="/settings?tab=banking"
        className="shrink-0 font-semibold underline hover:opacity-80"
      >
        {t('banking.bannerAction')}
      </Link>
    </div>
  )
}
