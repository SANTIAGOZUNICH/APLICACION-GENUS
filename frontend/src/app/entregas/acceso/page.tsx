import { redirect } from "next/navigation";

/** El enlace seguro por correo ya no existe: cualquier enlace viejo lleva al ingreso con usuario y contraseña. */
export default function Acceso() {
  redirect("/entregas");
}
