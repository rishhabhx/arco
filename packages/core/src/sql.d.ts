/** SQL files imported as text (`with { type: "text" }`): the shared schema in spec/store/. */
declare module "*.sql" {
  const text: string
  export default text
}
