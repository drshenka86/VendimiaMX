import { useEffect, useMemo, useState } from "react";
import { httpsCallable } from "firebase/functions";
import { collection, doc, getDoc, getDocs, setDoc, updateDoc, writeBatch } from "firebase/firestore";
import { useNavigate } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { db, functions } from "../firebase";
import logo from "../public/logo-vendimia.jpeg";
import SearchHighlight from "../components/SearchHighlight";
import AppNavigation from "../components/AppNavigation";
import LoadError from "../components/LoadError";

const defaultProduct = {
  idPallet: "",
  pallet: "",
  producto: "",
  descripcion: "",
  condicion: "NUEVO",
  cantidad: 1,
  costo: 0,
  precioMercado: 0,
  precioVenta: 0,
  precioVendido: null,
  estatus: "DISPONIBLE",
  idCliente: null,
  fechaAlta: new Date().toISOString().slice(0, 10),
  fechaVenta: null,
};

const defaultPallet = {
  codigo: "",
  costo: 0,
  envio: 0,
  fechaCompra: new Date().toISOString().slice(0, 10),
  estatus: "Activo",
};

const productCodeCollator = new Intl.Collator("es-MX", { numeric: true, sensitivity: "base" });

const maxCsvProducts = 450;
const productCsvHeaders = ["Identificador", "Producto", "Descripción", "Precio_mercado", "Precio_sugerido"];

function normalizeProductCsvHeader(header) {
  const normalized = String(header)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  const aliases = {
    identifier: "identificador",
    precioventa: "preciosugerido",
  };
  return aliases[normalized] || normalized;
}

function parseCsvRows(value) {
  const text = value.replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];

    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        field += character;
      }
    } else if (character === '"' && field === "") {
      quoted = true;
    } else if (character === "|") {
      row.push(field);
      field = "";
    } else if (character === "\n" || character === "\r") {
      row.push(field);
      if (row.some((cell) => cell.trim())) rows.push(row);
      row = [];
      field = "";
      if (character === "\r" && text[index + 1] === "\n") index += 1;
    } else {
      field += character;
    }
  }

  if (quoted) throw new Error("Hay una celda con comillas sin cerrar.");
  row.push(field);
  if (row.some((cell) => cell.trim())) rows.push(row);
  return rows;
}

function parseProductCsv(value) {
  const rows = parseCsvRows(value);
  if (rows.length < 2) throw new Error("Pega los encabezados y al menos una fila de productos.");

  const headers = rows[0].map(normalizeProductCsvHeader);
  if (new Set(headers).size !== headers.length) throw new Error("El CSV contiene encabezados duplicados.");
  const missingHeaders = productCsvHeaders
    .filter((header) => !headers.includes(normalizeProductCsvHeader(header)));
  if (missingHeaders.length) throw new Error(`Faltan encabezados obligatorios: ${missingHeaders.join(", ")}.`);
  if (rows.length - 1 > maxCsvProducts) throw new Error(`Puedes importar hasta ${maxCsvProducts} productos por carga.`);

  const indexes = Object.fromEntries(headers.map((header, index) => [header, index]));
  const getCell = (cells, name) => {
    const index = indexes[normalizeProductCsvHeader(name)];
    return index === undefined ? "" : String(cells[index] || "").trim();
  };

  return rows.slice(1).map((cells, rowIndex) => ({
    rowNumber: rowIndex + 2,
    identificador: getCell(cells, "identificador"),
    producto: getCell(cells, "producto"),
    descripcion: getCell(cells, "descripcion"),
    precioMercado: getCell(cells, "precioMercado") || "0",
    precioVenta: getCell(cells, "precioSugerido") || "0",
    cantidad: getCell(cells, "cantidad") || "1",
    sourceError: cells.length > headers.length
      ? `Fila ${rowIndex + 2}: hay más valores que encabezados. Regresa al CSV para corregirla.`
      : "",
  }));
}

function validateProductRows(rows, pallets, productos, palletId) {
  const pallet = pallets.find((item) => item.id === palletId);
  const palletCode = pallet ? String(pallet.codigo || pallet.id).trim().toUpperCase() : "";
  const knownCodes = new Set(productos.map((product) => String(product.codigoProducto || product.id || "").trim().toUpperCase()));
  const importedCodes = new Set();
  const today = new Date().toISOString().slice(0, 10);
  const rowResults = rows.map((row) => {
    const errors = row.sourceError ? [row.sourceError] : [];
    const identifier = String(row.identificador || "").trim().toUpperCase();
    const productName = String(row.producto || "").trim();

    if (!identifier) errors.push("El identificador es obligatorio.");
    else if (!/^[A-Z0-9_-]+$/.test(identifier)) {
      errors.push("El identificador solo puede contener letras, números, guiones y guiones bajos.");
    } else if (palletCode) {
      const codigoProducto = `${palletCode}-${identifier}`;
      if (knownCodes.has(codigoProducto) || importedCodes.has(codigoProducto)) {
        errors.push(`El código ${codigoProducto} ya está registrado o repetido en el CSV.`);
      }
      importedCodes.add(codigoProducto);
    }

    if (!productName) errors.push("El producto es obligatorio.");

    const parsePrice = (value, label) => {
      const text = String(value || "").trim();
      if (!text) return 0;
      const number = Number(text);
      if (!Number.isFinite(number) || number < 0) {
        errors.push(`${label} debe ser un número igual o mayor que cero.`);
        return null;
      }
      return number;
    };
    const precioMercado = parsePrice(row.precioMercado, "Precio de mercado");
    const precioVenta = parsePrice(row.precioVenta, "Precio sugerido");
    const quantityText = String(row.cantidad || "").trim();
    const cantidad = quantityText ? Number(quantityText) : 1;
    if (!Number.isInteger(cantidad) || cantidad < 1) {
      errors.push("Cantidad debe ser un número entero mayor que cero.");
    }

    const payload = errors.length || !pallet ? null : {
      idPallet: pallet.id,
      pallet: palletCode,
      producto: productName,
      descripcion: String(row.descripcion || "").trim(),
      condicion: "NUEVO",
      cantidad,
      costo: 0,
      precioMercado,
      precioVenta,
      precioVendido: null,
      estatus: "DISPONIBLE",
      idCliente: null,
      fechaAlta: today,
      fechaVenta: null,
    };

    return {
      ...row,
      errors,
      product: payload ? { codigoProducto: `${palletCode}-${identifier}`, payload } : null,
    };
  });

  return {
    rowResults,
    validProducts: rowResults.map((row) => row.product).filter(Boolean),
    globalErrors: pallet ? [] : ["Selecciona un pallet activo para esta carga."],
  };
}

export default function Productos() {
  const { currentUser, logout } = useAuth();
  const navigate = useNavigate();

  const [perfil, setPerfil] = useState(null);
  const [productos, setProductos] = useState([]);
  const [pallets, setPallets] = useState([]);
  const [query, setQuery] = useState("");
  const [productPage, setProductPage] = useState(1);
  const [menuOpen, setMenuOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [palletModalOpen, setPalletModalOpen] = useState(false);
  const [csvModalOpen, setCsvModalOpen] = useState(false);
  const [csvText, setCsvText] = useState("");
  const [csvPalletId, setCsvPalletId] = useState("");
  const [csvStep, setCsvStep] = useState("input");
  const [csvRows, setCsvRows] = useState([]);
  const [csvInputError, setCsvInputError] = useState("");
  const [csvReviewPage, setCsvReviewPage] = useState(1);
  const [productToDelete, setProductToDelete] = useState(null);
  const [editingProduct, setEditingProduct] = useState(null);
  const [productForm, setProductForm] = useState(defaultProduct);
  const [productIdentifier, setProductIdentifier] = useState("");
  const [palletForm, setPalletForm] = useState(defaultPallet);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [toastError, setToastError] = useState("");
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadAttempt, setLoadAttempt] = useState(0);

  useEffect(() => {
    let mounted = true;

    async function loadInitialData() {
      setLoading(true);
      setError("");
      if (!currentUser) {
        setLoading(false);
        return;
      }

      const [profileResult, productsResult, palletsResult] = await Promise.allSettled([
        getDoc(doc(db, "usuarios", currentUser.uid)),
        getDocs(collection(db, "productos")),
        getDocs(collection(db, "pallets")),
      ]);
      if (!mounted) return;

      const errors = [];
      if (profileResult.status === "fulfilled") {
        if (profileResult.value.exists()) setPerfil(profileResult.value.data());
        else errors.push("No se encontró el perfil del usuario.");
      } else {
        console.error("No se pudo cargar el perfil:", profileResult.reason);
        errors.push("No se pudo cargar el perfil.");
      }

      if (productsResult.status === "fulfilled") {
        setProductos(productsResult.value.docs.map((item) => ({ id: item.id, ...item.data() })));
      } else {
        console.error("No se pudieron cargar los productos:", productsResult.reason);
        errors.push("No se pudo consultar la colección de productos.");
      }

      if (palletsResult.status === "fulfilled") {
        setPallets(palletsResult.value.docs
          .map((item) => ({ id: item.id, ...item.data() }))
          .filter((pallet) => String(pallet.estatus || "").toLowerCase() === "activo")
          .sort((a, b) => String(a.codigo || a.id).localeCompare(String(b.codigo || b.id))));
      } else {
        console.error("No se pudieron cargar los pallets:", palletsResult.reason);
        errors.push("No se pudo consultar la colección de pallets.");
      }
      setError(errors.join(" "));
      setLoading(false);
    }

    loadInitialData();
    return () => { mounted = false; };
  }, [currentUser, loadAttempt]);

  const nombre = perfil?.nombre || currentUser?.displayName || "Usuario";
  const iniciales = nombre
    .split(" ")
    .map((parte) => parte[0])
    .slice(0, 2)
    .join("")
    .toUpperCase();
  const rolActual = String(perfil?.rol || "").trim().toLowerCase();
  const puedeOperarVentas = ["admin", "administrador", "vendedor"].includes(rolActual) && perfil?.activo === true;
  const puedeAdministrarUsuarios = ["admin", "administrador"].includes(rolActual) && perfil?.activo === true;

  const productosFiltrados = useMemo(
    () => productos
      .filter((producto) => `${producto.codigoProducto || producto.id} ${producto.pallet} ${producto.producto} ${producto.estatus}`.toLowerCase().includes(query.toLowerCase()))
      .sort((left, right) => productCodeCollator.compare(
        String(left.codigoProducto || left.id),
        String(right.codigoProducto || right.id),
      )),
    [productos, query]
  );
  const totalProductPages = Math.max(1, Math.ceil(productosFiltrados.length / 10));
  const paginaActual = Math.min(productPage, totalProductPages);
  const productosVisibles = productosFiltrados.slice((paginaActual - 1) * 10, paginaActual * 10);
  const csvPreview = useMemo(
    () => csvStep === "review" ? validateProductRows(csvRows, pallets, productos, csvPalletId) : null,
    [csvStep, csvRows, csvPalletId, pallets, productos]
  );
  const csvReviewPageSize = 15;
  const csvReviewPageCount = Math.max(1, Math.ceil(csvRows.length / csvReviewPageSize));
  const currentCsvReviewPage = Math.min(csvReviewPage, csvReviewPageCount);
  const visibleCsvRows = csvPreview?.rowResults.slice(
    (currentCsvReviewPage - 1) * csvReviewPageSize,
    currentCsvReviewPage * csvReviewPageSize
  ) || [];
  const csvInvalidRowCount = csvPreview?.rowResults.filter((row) => row.errors.length).length || 0;
  const csvHasErrors = Boolean(csvPreview && (csvPreview.globalErrors.length || csvInvalidRowCount));

  useEffect(() => {
    setProductPage(1);
  }, [query]);

  const openNewProductModal = () => {
    setEditingProduct(null);
    setProductForm({ ...defaultProduct, idPallet: pallets[0]?.id || "", pallet: pallets[0]?.codigo || "", fechaAlta: new Date().toISOString().slice(0, 10), cantidad: 1 });
    setProductIdentifier("");
    setModalOpen(true);
  };

  const openCsvModal = () => {
    setCsvPalletId(pallets[0]?.id || "");
    setCsvText("");
    setCsvRows([]);
    setCsvStep("input");
    setCsvInputError("");
    setCsvReviewPage(1);
    setCsvModalOpen(true);
  };

  const closeCsvModal = () => {
    setCsvModalOpen(false);
    setCsvText("");
    setCsvRows([]);
    setCsvStep("input");
    setCsvInputError("");
    setCsvPalletId("");
    setCsvReviewPage(1);
  };

  const handleCsvReview = () => {
    try {
      setCsvRows(parseProductCsv(csvText));
      setCsvStep("review");
      setCsvReviewPage(1);
      setCsvInputError("");
    } catch (parseError) {
      setCsvInputError(parseError.message);
    }
  };

  const updateCsvRow = (rowNumber, field, value) => {
    setCsvRows((rows) => rows.map((row) => row.rowNumber === rowNumber ? { ...row, [field]: value } : row));
  };

  const openEditProductModal = (producto) => {
    setEditingProduct(producto);
    const codigoPallet = producto.pallet || "";
    const codigoProducto = producto.codigoProducto || "";
    const prefijo = codigoPallet ? `${codigoPallet}-` : "";
    const identificador = codigoProducto.startsWith(prefijo) ? codigoProducto.slice(prefijo.length) : codigoProducto;
    setProductForm({
      ...producto,
      cantidad: producto.cantidad ?? 1,
      fechaAlta: producto.fechaAlta || new Date().toISOString().slice(0, 10),
      idPallet: producto.idPallet || "",
    });
    setProductIdentifier(identificador);
    setModalOpen(true);
  };

  const closeModal = () => {
    setModalOpen(false);
    setEditingProduct(null);
    setProductForm({ ...defaultProduct, fechaAlta: new Date().toISOString().slice(0, 10), cantidad: 1 });
    setProductIdentifier("");
  };

  const openNewPalletModal = () => {
    setPalletForm({ ...defaultPallet, fechaCompra: new Date().toISOString().slice(0, 10) });
    setPalletModalOpen(true);
  };

  const closePalletModal = () => {
    setPalletModalOpen(false);
    setPalletForm({ ...defaultPallet, fechaCompra: new Date().toISOString().slice(0, 10) });
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    setSaving(true);
    setError("");

    try {
      const codigoPallet = String(productForm.pallet || "").trim().toUpperCase();
      const identificador = String(productIdentifier || "").trim().toUpperCase();
      const codigoProducto = codigoPallet && identificador ? `${codigoPallet}-${identificador}` : "";
      const idProducto = editingProduct?.idProducto || crypto.randomUUID();
      const productValues = { ...productForm };
      delete productValues.id;
      const quantityText = String(productForm.cantidad ?? "").trim();
      const cantidad = Number(quantityText);
      if (!quantityText || !Number.isInteger(cantidad) || cantidad < 0) {
        throw new Error("Cantidad debe ser un número entero mayor o igual a cero.");
      }

      const payload = {
        ...productValues,
        idProducto,
        codigoProducto,
        pallet: codigoPallet,
        cantidad,
        costo: Number(productForm.costo || 0),
        precioMercado: Number(productForm.precioMercado || 0),
        precioVenta: Number(productForm.precioVenta || 0),
        fechaAlta: editingProduct?.fechaAlta || new Date().toISOString().slice(0, 10),
        ...(!editingProduct && { precioVendido: null, idCliente: null, fechaVenta: null }),
      };

      if (!payload.pallet || !identificador || !payload.producto) {
        throw new Error("Los campos pallet, identificador y producto son obligatorios.");
      }

      const productosSnapshot = await getDocs(collection(db, "productos"));
      const duplicate = productosSnapshot.docs.find((item) => {
        const data = item.data();
        const existingCode = data.codigoProducto || data.id || item.id;
        return existingCode === codigoProducto && item.id !== editingProduct?.id;
      });

      if (duplicate) {
        throw new Error(`El código de producto ${codigoProducto} ya está registrado.`);
      }

      if (editingProduct) {
        const targetId = editingProduct.id;
        await updateDoc(doc(db, "productos", targetId), payload);
        setProductos((actuales) => actuales.map((producto) => (producto.id === editingProduct.id ? { ...producto, ...payload } : producto)));
        setToast("Producto actualizado correctamente");
      } else {
        await setDoc(doc(db, "productos", idProducto), payload);
        setProductos((actuales) => [
          ...actuales,
          { id: idProducto, ...payload },
        ]);
        setToast("Producto agregado correctamente");
      }

      closeModal();
      window.setTimeout(() => setToast(""), 3500);
    } catch (err) {
      console.error(err);
      const mensaje = err?.message || `No se pudo guardar el producto (${err?.code || "unknown"}).`;
      setToastError(mensaje);
      window.setTimeout(() => setToastError(""), 4500);
    } finally {
      setSaving(false);
    }
  };

  const handlePalletSubmit = async (event) => {
    event.preventDefault();
    setSaving(true);

    try {
      const codigo = palletForm.codigo.trim().toUpperCase();
      const idPallet = crypto.randomUUID();
      const payload = {
        idPallet,
        codigo,
        costo: Number(palletForm.costo || 0),
        envio: Number(palletForm.envio || 0),
        fechaCompra: palletForm.fechaCompra || new Date().toISOString().slice(0, 10),
        estatus: palletForm.estatus,
      };

      if (!codigo) {
        throw new Error("El código del pallet es obligatorio.");
      }

      const palletQuery = await getDocs(collection(db, "pallets"));
      const palletSnap = palletQuery.docs.find((item) => String(item.data().codigo || "").toUpperCase() === codigo);

      if (palletSnap) {
        throw new Error(`El pallet ${codigo} ya está registrado.`);
      }

      const palletRef = doc(db, "pallets", idPallet);
      await setDoc(palletRef, payload);
      setPallets((actuales) => [...actuales, { id: idPallet, ...payload }].sort((a, b) => String(a.codigo).localeCompare(String(b.codigo))));
      closePalletModal();
      setToast("Pallet registrado correctamente");
      window.setTimeout(() => setToast(""), 3500);
    } catch (err) {
      console.error(err);
      setToastError(err?.message || `No se pudo registrar el pallet (${err?.code || "unknown"}).`);
      window.setTimeout(() => setToastError(""), 4500);
    } finally {
      setSaving(false);
    }
  };

  const handleCsvImport = async () => {
    if (!csvPreview?.validProducts.length || csvHasErrors) return;

    setSaving(true);
    try {
      const productsToImport = csvPreview.validProducts.map(({ codigoProducto, payload }) => {
        const idProducto = crypto.randomUUID();
        return {
          id: idProducto,
          payload: { ...payload, idProducto, codigoProducto },
        };
      });
      const currentProducts = await getDocs(collection(db, "productos"));
      const currentCodes = new Set(currentProducts.docs.map((item) => {
        const data = item.data();
        return String(data.codigoProducto || data.id || item.id).trim().toUpperCase();
      }));
      const duplicate = productsToImport.find(({ payload }) => currentCodes.has(payload.codigoProducto));
      if (duplicate) throw new Error(`El código ${duplicate.payload.codigoProducto} ya está registrado. Actualiza la página y vuelve a validar el CSV.`);

      const batch = writeBatch(db);
      productsToImport.forEach(({ id, payload }) => {
        batch.set(doc(db, "productos", id), payload);
      });
      await batch.commit();
      setProductos((actuales) => [...actuales, ...productsToImport.map(({ id, payload }) => ({ id, ...payload }))]);
      closeCsvModal();
      setToast(`Se importaron ${csvPreview.validProducts.length} productos correctamente.`);
      window.setTimeout(() => setToast(""), 3500);
    } catch (err) {
      console.error("No se pudieron importar los productos:", err);
      setToastError(err?.code
        ? `No se pudo completar la importación (${err.code}). No se guardó ningún producto.`
        : err?.message || "No se pudo completar la importación. No se guardó ningún producto.");
      window.setTimeout(() => setToastError(""), 4500);
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteProduct = async () => {
    if (!productToDelete?.id) {
      return;
    }

    setSaving(true);
    try {
      const deleteProductSafely = httpsCallable(functions, "deleteProductSafely");
      await deleteProductSafely({ productId: productToDelete.id });
      setProductos((actuales) => actuales.filter((producto) => producto.id !== productToDelete.id));
      setProductToDelete(null);
      setToast("Producto eliminado correctamente");
      window.setTimeout(() => setToast(""), 3500);
    } catch (err) {
      console.error(err);
      const code = String(err?.code || "").split("/").pop();
      const message = code === "failed-precondition"
        ? "No se puede eliminar un producto con apartados pendientes."
        : code === "unauthenticated"
        ? "Inicia sesión para eliminar productos."
        : code === "permission-denied"
        ? "Tu cuenta no tiene permisos de administrador activos para eliminar productos."
        : code === "not-found"
        ? "No se encontró el producto que intentas eliminar."
        : code === "internal"
        ? "El servicio de eliminación de productos no pudo ejecutarse. Verifica que deleteProductSafely esté desplegada y que su servicio de Cloud Run permita el acceso de la aplicación."
        : `No se pudo eliminar el producto (${code || "unknown"}).`;
      setToastError(message);
      window.setTimeout(() => setToastError(""), 4500);
    } finally {
      setSaving(false);
    }
  };

  async function handleLogout() {
    await logout();
    navigate("/login");
  }

  return (
    <div className="app-shell users-page products-page">
      <AppNavigation activePage="productos" menuOpen={menuOpen} onClose={setMenuOpen} showUsers={puedeAdministrarUsuarios} showSales={puedeOperarVentas} />

      <main className="dashboard-main" id="productos">
        <header className="topbar">
          <div className="topbar-brand">
            <button className="mobile-menu" aria-expanded={menuOpen} aria-label={menuOpen ? "Cerrar menú" : "Abrir menú"} onClick={() => setMenuOpen((abierto) => !abierto)}>{menuOpen ? "×" : "☰"}</button>
            <img src={logo} alt="La Vendimia" />
          </div>
          <div className="topbar-actions"><button className="icon-button" title="Notificaciones" aria-label="Notificaciones">✉<span className="notification-dot" /></button><button className="avatar profile-avatar-trigger" onClick={() => setProfileOpen((abierto) => !abierto)} aria-label="Abrir perfil" aria-expanded={profileOpen}>{iniciales}</button></div>
        </header>

        {profileOpen && <section className="profile-popover" aria-label="Menú de perfil">
          <div className="profile-popover-head"><span className="avatar profile-popover-avatar">{iniciales}</span><strong>{nombre}</strong><span>{perfil?.rol || "Administrador"}</span><small>{perfil?.email || currentUser?.email}</small></div>
          <div className="profile-popover-links profile-popover-bottom"><button onClick={handleLogout}>↪ <span>Cerrar sesión</span></button></div>
        </section>}

        {error && <LoadError message={error} onRetry={() => {
          setLoading(true);
          setLoadAttempt((attempt) => attempt + 1);
        }} />}

        <section className="users-heading">
          <h1>Productos</h1>
          <div className="page-actions">
            {puedeAdministrarUsuarios && <button className="secondary-action-button" type="button" onClick={openNewPalletModal}>＋ Nuevo pallet</button>}
            {puedeAdministrarUsuarios && <button className="secondary-action-button" type="button" onClick={openCsvModal} disabled={loading || Boolean(error) || !pallets.length}>⇧ Carga masiva CSV</button>}
            {puedeAdministrarUsuarios && <button className="users-primary-button" type="button" onClick={openNewProductModal}>＋ Nuevo producto</button>}
          </div>
        </section>

        <section className="users-card">
          <div className="users-toolbar">
            <label className="users-search"><span aria-hidden="true">⌕</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Buscar producto..." aria-label="Buscar producto" /></label>
            <span className="users-count">{productosFiltrados.length} productos</span>
          </div>

          <div className="users-table-wrap">
            {loading ? <div className="users-empty">Cargando productos...</div> : productosVisibles.length ? (
              <table className="users-table products-table">
                <thead>
                  <tr>
                    <th>ID</th>
                    <th>Pallet</th>
                    <th>Producto</th>
                    <th>Cantidad</th>
                    <th>Precio</th>
                    <th>Estatus</th>
                    {puedeAdministrarUsuarios && <th>Acciones</th>}
                  </tr>
                </thead>
                <tbody>
                  {productosVisibles.map((producto) => (
                    <tr key={producto.id || producto.producto}>
                      <td data-label="ID"><strong><SearchHighlight value={producto.codigoProducto || producto.id} query={query} /></strong></td>
                      <td data-label="Pallet"><SearchHighlight value={producto.pallet} query={query} /></td>
                      <td data-label="Producto"><strong><SearchHighlight value={producto.producto || "Sin nombre"} query={query} /></strong></td>
                      <td data-label="Cantidad">{producto.cantidad ?? 1}</td>
                      <td data-label="Precio">${Number(producto.precioVenta || 0).toFixed(2)}</td>
                      <td data-label="Estatus"><span className={`status-pill ${producto.estatus === "VENDIDO" ? "inactive" : ""}`}>{producto.estatus === "NUEVO" ? "Nuevo" : producto.estatus === "APARTADO" ? "Apartado" : producto.estatus === "VENDIDO" ? "Vendido" : producto.estatus === "CANCELADO" ? "Cancelado" : "Disponible"}</span></td>
                      {puedeAdministrarUsuarios && <td data-label="Acciones">
                        <button className="table-action" onClick={() => openEditProductModal(producto)}>Editar</button>
                        <button className="table-action danger" onClick={() => setProductToDelete(producto)}>Eliminar</button>
                      </td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <div className="users-empty">{error || (query ? "No hay productos que coincidan con la búsqueda." : "No hay productos registrados en Firebase.")}</div>
            )}
          </div>

          <div className="users-footer">
            <span>Mostrando {productosFiltrados.length ? (paginaActual - 1) * 10 + 1 : 0}-{Math.min(paginaActual * 10, productosFiltrados.length)} de {productosFiltrados.length}</span>
            <div className="pagination">
              <button disabled={paginaActual === 1} onClick={() => setProductPage((pagina) => Math.max(1, pagina - 1))}>‹</button>
              <button className="current">{paginaActual}</button>
              <button disabled={paginaActual === totalProductPages} onClick={() => setProductPage((pagina) => Math.min(totalProductPages, pagina + 1))}>›</button>
            </div>
          </div>
        </section>
      </main>

      {modalOpen && (
        <div className="modal-overlay" role="presentation">
          <form className="user-modal" role="dialog" aria-modal="true" aria-labelledby="product-title" onClick={(event) => event.stopPropagation()} onSubmit={handleSubmit}>
            <button type="button" className="modal-close" onClick={closeModal} aria-label="Cerrar">×</button>
            <h2 id="product-title">{editingProduct ? "Editar producto" : "Nuevo producto"}</h2>

            <div style={{ display: "grid", gap: "12px", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))" }}>
              <label>Pallet<select required value={productForm.idPallet} onChange={(event) => { const pallet = pallets.find((item) => item.id === event.target.value); setProductForm({ ...productForm, idPallet: event.target.value, pallet: pallet?.codigo || "" }); }}>
                <option value="">Selecciona un pallet activo</option>
                {pallets.map((pallet) => <option key={pallet.id} value={pallet.id}>{pallet.codigo || pallet.id}</option>)}
              </select></label>
              <label>Identificador del producto<input required value={productIdentifier} onChange={(event) => setProductIdentifier(event.target.value.replace(/[^a-zA-Z0-9-_]/g, ""))} placeholder="Ej. 001" /></label>
              <div className="product-id-preview" style={{ gridColumn: "1 / -1" }}><span>Código del producto</span><strong>{productForm.pallet && productIdentifier ? `${productForm.pallet}-${productIdentifier.toUpperCase()}` : "Se generará al seleccionar pallet e identificador"}</strong></div>
              <label style={{ gridColumn: "1 / -1" }}>Producto<input required value={productForm.producto} onChange={(event) => setProductForm({ ...productForm, producto: event.target.value })} placeholder="Ej. Cafetera programable de 12 tazas" /></label>
              <label className="product-description-field" style={{ gridColumn: "1 / -1" }}><span>Descripción</span><textarea rows="4" value={productForm.descripcion} onChange={(event) => setProductForm({ ...productForm, descripcion: event.target.value })} placeholder="Agrega características, estado y detalles relevantes del producto" /></label>
              <label>Condición<select value={productForm.condicion} onChange={(event) => setProductForm({ ...productForm, condicion: event.target.value })}><option value="NUEVO">Nuevo</option><option value="NUEVO_EMPAQUE_DANADO">Nuevo empaque dañado</option><option value="USADO">Usado</option><option value="INCOMPLETO">Incompleto</option><option value="DANADO">Dañado</option></select></label>
              <label>Estatus<select value={productForm.estatus} onChange={(event) => setProductForm({ ...productForm, estatus: event.target.value })}><option value="DISPONIBLE">Disponible</option><option value="APARTADO">Apartado</option><option value="VENDIDO">Vendido</option><option value="CANCELADO">Cancelado</option></select></label>
              <label>Costo<input type="number" min="0" step="0.01" value={productForm.costo} onChange={(event) => setProductForm({ ...productForm, costo: event.target.value })} placeholder="0.00" /></label>
              <label>Precio de mercado<input type="number" min="0" step="0.01" value={productForm.precioMercado} onChange={(event) => setProductForm({ ...productForm, precioMercado: event.target.value })} placeholder="0.00" /></label>
              <label>Precio de venta<input type="number" min="0" step="0.01" value={productForm.precioVenta} onChange={(event) => setProductForm({ ...productForm, precioVenta: event.target.value })} placeholder="0.00" /></label>
              <label>Cantidad<input required type="number" min="0" step="1" value={productForm.cantidad} onChange={(event) => setProductForm({ ...productForm, cantidad: event.target.value })} placeholder="1" /></label>
            </div>

            <div className="modal-actions">
              <button type="submit" className="users-primary-button" disabled={saving}>{saving ? "Guardando..." : editingProduct ? "Guardar cambios" : "Guardar producto"}</button>
              <button type="button" className="modal-cancel" onClick={closeModal}>Cancelar</button>
            </div>
          </form>
        </div>
      )}

      {productToDelete && (
        <div className="modal-overlay" role="presentation">
          <section className="user-modal confirm-modal" role="dialog" aria-modal="true" aria-labelledby="delete-product-title" onClick={(event) => event.stopPropagation()}>
            <button className="modal-close" onClick={() => setProductToDelete(null)} aria-label="Cerrar">×</button>
            <h2 id="delete-product-title">Eliminar producto</h2>
            <div className="confirm-message">¿Quieres eliminar el producto <strong>{productToDelete.producto}</strong>? Esta acción no se puede deshacer.</div>
            <div className="modal-actions">
              <button className="danger-button" onClick={handleDeleteProduct} disabled={saving}>{saving ? "Eliminando..." : "Eliminar producto"}</button>
              <button className="modal-cancel" onClick={() => setProductToDelete(null)}>Cancelar</button>
            </div>
          </section>
        </div>
      )}

      {palletModalOpen && (
        <div className="modal-overlay" role="presentation">
          <form className="user-modal" role="dialog" aria-modal="true" aria-labelledby="pallet-title" onClick={(event) => event.stopPropagation()} onSubmit={handlePalletSubmit}>
            <button type="button" className="modal-close" onClick={closePalletModal} aria-label="Cerrar">×</button>
            <h2 id="pallet-title">Nuevo pallet</h2>

            <label>Código del pallet<input required value={palletForm.codigo} onChange={(event) => setPalletForm({ ...palletForm, codigo: event.target.value.toUpperCase() })} placeholder="P001" /></label>
            <div className="pallet-form-grid">
              <label>Costo<input required type="number" min="0" step="0.01" value={palletForm.costo} onChange={(event) => setPalletForm({ ...palletForm, costo: event.target.value })} placeholder="4500.00" /></label>
              <label>Envío<input required type="number" min="0" step="0.01" value={palletForm.envio} onChange={(event) => setPalletForm({ ...palletForm, envio: event.target.value })} placeholder="850.00" /></label>
            </div>
            <div className="pallet-form-grid">
              <label>Fecha de compra<input required type="date" value={palletForm.fechaCompra} onChange={(event) => setPalletForm({ ...palletForm, fechaCompra: event.target.value })} /></label>
              <label>Estatus<select value={palletForm.estatus} onChange={(event) => setPalletForm({ ...palletForm, estatus: event.target.value })}><option value="Activo">Activo</option><option value="Finalizado">Finalizado</option><option value="Cancelado">Cancelado</option></select></label>
            </div>

            <div className="modal-actions">
              <button type="submit" className="users-primary-button" disabled={saving}>{saving ? "Guardando..." : "Guardar pallet"}</button>
              <button type="button" className="modal-cancel" onClick={closePalletModal}>Cancelar</button>
            </div>
          </form>
        </div>
      )}

      {csvModalOpen && (
        <div className="modal-overlay" role="presentation">
          <section className="user-modal csv-modal" role="dialog" aria-modal="true" aria-labelledby="csv-title" onClick={(event) => event.stopPropagation()}>
            <button type="button" className="modal-close" onClick={closeCsvModal} aria-label="Cerrar" disabled={saving}>×</button>
            <h2 id="csv-title">Carga masiva de productos</h2>
            <p className="modal-subtitle">{csvStep === "input" ? "Pega el CSV para revisar y editar los productos antes de guardarlos." : "Revisa los datos y corrige cualquier fila marcada antes de importar."}</p>
            <label htmlFor="csv-pallet">Pallet activo<select id="csv-pallet" required value={csvPalletId} onChange={(event) => setCsvPalletId(event.target.value)} disabled={saving}>
              <option value="">Selecciona un pallet activo</option>
              {pallets.map((pallet) => <option key={pallet.id} value={pallet.id}>{pallet.codigo || pallet.id}</option>)}
            </select></label>
            {csvStep === "input" ? (
              <>
                <label htmlFor="products-csv">CSV<textarea id="products-csv" rows="8" value={csvText} onChange={(event) => { setCsvText(event.target.value); setCsvInputError(""); }} placeholder="Pega aquí el CSV separado por |" disabled={saving} /></label>
                <p className="csv-help-text">La columna Cantidad es opcional; si se omite o queda vacía, se asignará 1.</p>
                {csvInputError && <div className="dashboard-alert csv-input-error" role="alert">{csvInputError}</div>}
                <div className="modal-actions">
                  <button type="button" className="users-primary-button" onClick={handleCsvReview} disabled={saving || !csvText.trim()}>Revisar datos</button>
                  <button type="button" className="modal-cancel" onClick={closeCsvModal} disabled={saving}>Cancelar</button>
                </div>
              </>
            ) : (
              <>
                <div className="csv-review-summary" aria-live="polite">
                  <strong>{csvPreview?.validProducts.length || 0} de {csvRows.length} productos listos para importar</strong>
                  {csvInvalidRowCount > 0 && <span className="csv-review-error-count">{csvInvalidRowCount} filas por corregir</span>}
                </div>
                {csvPreview?.globalErrors.map((message) => <div className="dashboard-alert csv-input-error" role="alert" key={message}>{message}</div>)}
                <div className="csv-review-grid-wrap">
                  <table className="csv-review-table">
                    <thead>
                      <tr>
                        <th>Identificador</th>
                        <th>Producto</th>
                        <th>Descripción</th>
                        <th>Precio mercado</th>
                        <th>Precio sugerido</th>
                        <th>Cantidad</th>
                        <th>Revisión</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visibleCsvRows.map((row) => (
                        <tr key={row.rowNumber} className={row.errors.length || csvPreview.globalErrors.length ? "csv-row-invalid" : ""}>
                          <td><input aria-label={`Fila ${row.rowNumber}, identificador`} value={row.identificador} onChange={(event) => updateCsvRow(row.rowNumber, "identificador", event.target.value)} disabled={saving} /></td>
                          <td><input aria-label={`Fila ${row.rowNumber}, producto`} value={row.producto} onChange={(event) => updateCsvRow(row.rowNumber, "producto", event.target.value)} disabled={saving} /></td>
                          <td><input aria-label={`Fila ${row.rowNumber}, descripción`} value={row.descripcion} onChange={(event) => updateCsvRow(row.rowNumber, "descripcion", event.target.value)} disabled={saving} /></td>
                          <td><input aria-label={`Fila ${row.rowNumber}, precio de mercado`} type="number" min="0" step="any" value={row.precioMercado} onChange={(event) => updateCsvRow(row.rowNumber, "precioMercado", event.target.value)} disabled={saving} /></td>
                          <td><input aria-label={`Fila ${row.rowNumber}, precio sugerido`} type="number" min="0" step="any" value={row.precioVenta} onChange={(event) => updateCsvRow(row.rowNumber, "precioVenta", event.target.value)} disabled={saving} /></td>
                          <td><input aria-label={`Fila ${row.rowNumber}, cantidad`} type="number" min="1" step="1" value={row.cantidad} onChange={(event) => updateCsvRow(row.rowNumber, "cantidad", event.target.value || "1")} disabled={saving} /></td>
                          <td>
                            {row.errors.length
                              ? <ul className="csv-row-errors">{row.errors.map((message) => <li key={message}>{message}</li>)}</ul>
                              : csvPreview.globalErrors.length
                                ? <span className="csv-row-errors">Selecciona un pallet</span>
                              : <span className="csv-row-ready">Listo</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="csv-review-pagination">
                  <span>Mostrando {csvRows.length ? (currentCsvReviewPage - 1) * csvReviewPageSize + 1 : 0}-{Math.min(currentCsvReviewPage * csvReviewPageSize, csvRows.length)} de {csvRows.length}</span>
                  {csvReviewPageCount > 1 && <div className="pagination">
                    <button type="button" aria-label="Página anterior" disabled={currentCsvReviewPage === 1} onClick={() => setCsvReviewPage((page) => Math.max(1, page - 1))}>‹</button>
                    <button type="button" className="current" aria-current="page">{currentCsvReviewPage}</button>
                    <button type="button" aria-label="Página siguiente" disabled={currentCsvReviewPage === csvReviewPageCount} onClick={() => setCsvReviewPage((page) => Math.min(csvReviewPageCount, page + 1))}>›</button>
                  </div>}
                </div>
                <div className="modal-actions">
                  <button type="button" className="modal-cancel" onClick={() => setCsvStep("input")} disabled={saving}>Volver al CSV</button>
                  <button type="button" className="users-primary-button" onClick={handleCsvImport} disabled={saving || !csvPreview?.validProducts.length || csvHasErrors}>{saving ? "Importando..." : `Importar ${csvPreview?.validProducts.length || 0} productos`}</button>
                  <button type="button" className="modal-cancel" onClick={closeCsvModal} disabled={saving}>Cancelar</button>
                </div>
              </>
            )}
          </section>
        </div>
      )}

      {toast && <div className="success-toast" role="status">{toast}</div>}
      {toastError && <div className="success-toast error-toast" role="alert">{toastError}</div>}
    </div>
  );
}
