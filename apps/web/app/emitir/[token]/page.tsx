import EmitirPublicoClient from './EmitirPublicoClient'

export const metadata = {
  title: 'Emitir nota',
  robots: { index: false, follow: false }, // links secretos não devem ser indexados
}

export default async function EmitirPublicoPage(props: { params: Promise<{ token: string }> }) {
  const params = await props.params
  return <EmitirPublicoClient token={params.token} />
}
